-- One-way envelope issuance (draft -> completed) without counterparty signers
-- or approvers. Publishes immutable sent-document pointers, optional CC-only
-- notification recipients (0..50), and two hash-chained audit events
-- (`envelope.issued` followed immediately by `envelope.completed`) in one
-- atomic D1 batch boundary.

CREATE TABLE envelope_issue_command (
  envelope_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent')),
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  expected_generation INTEGER NOT NULL CHECK (expected_generation > 0),
  commit_sha TEXT NOT NULL,
  document_set_hash TEXT NOT NULL,
  document_count INTEGER NOT NULL CHECK (document_count BETWEEN 1 AND 20),
  sent_documents_json TEXT NOT NULL,
  recipient_count INTEGER NOT NULL CHECK (recipient_count BETWEEN 0 AND 50),
  recipients_json TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  previous_audit_hash TEXT NOT NULL,
  issue_audit_event_id TEXT NOT NULL,
  issue_audit_sequence INTEGER NOT NULL CHECK (issue_audit_sequence > 1),
  issue_audit_event_hash TEXT NOT NULL,
  issue_audit_payload_json TEXT NOT NULL,
  completed_audit_event_id TEXT NOT NULL,
  completed_audit_sequence INTEGER NOT NULL CHECK (
    completed_audit_sequence = issue_audit_sequence + 1
  ),
  completed_audit_event_hash TEXT NOT NULL,
  completed_audit_payload_json TEXT NOT NULL,
  PRIMARY KEY (actor_type, actor_id, idempotency_key),
  UNIQUE (issue_audit_event_id),
  UNIQUE (completed_audit_event_id),
  FOREIGN KEY (envelope_id) REFERENCES envelope(id),
  CONSTRAINT envelope_issue_command_commit_sha CHECK (
    length(commit_sha) = 40 AND commit_sha NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT envelope_issue_command_docset_hash CHECK (
    length(document_set_hash) = 64 AND document_set_hash NOT GLOB '*[^0-9a-f]*'
  ),
  CONSTRAINT envelope_issue_command_issued_at_iso CHECK (
    length(issued_at) = 24
    AND strftime('%Y-%m-%dT%H:%M:%fZ', issued_at) IS issued_at
  )
);

CREATE INDEX envelope_issue_command_envelope
  ON envelope_issue_command(envelope_id, issued_at DESC);

CREATE TABLE envelope_issue_publish (
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  PRIMARY KEY (actor_type, actor_id, idempotency_key),
  FOREIGN KEY (actor_type, actor_id, idempotency_key)
    REFERENCES envelope_issue_command(actor_type, actor_id, idempotency_key)
);

-- Pre-publish guard when the command row lands at the start of the D1 batch:
-- verify the target is still an unissued draft at the exact expected commit
-- with no placed fields, then clear any stale pre-reopen draft recipients so
-- the batch can insert the exact CC-only roster before publish. Any failure in
-- the later publish guard rolls the whole D1 batch back together.
CREATE TRIGGER envelope_issue_command_prepare
AFTER INSERT ON envelope_issue_command
BEGIN
  SELECT (CASE WHEN NOT EXISTS (
    SELECT 1 FROM envelope
    WHERE id = NEW.envelope_id
      AND status = 'draft'
      AND sent_commit_sha IS NULL
      AND repository_generation = NEW.expected_generation
      AND repository_head = NEW.commit_sha
      AND NOT EXISTS (
        SELECT 1 FROM envelope_field field
        WHERE field.envelope_id = NEW.envelope_id
      )
      AND EXISTS (
        SELECT 1 FROM audit_event previous
        WHERE previous.envelope_id = NEW.envelope_id
          AND previous.sequence = NEW.issue_audit_sequence - 1
          AND previous.event_hash = NEW.previous_audit_hash
      )
      AND NOT EXISTS (
        SELECT 1 FROM audit_event newer
        WHERE newer.envelope_id = NEW.envelope_id
          AND newer.sequence >= NEW.issue_audit_sequence
      )
  ) THEN RAISE(ABORT, 'envelope issue prepare conflict') END);

  DELETE FROM recipient
  WHERE envelope_id = NEW.envelope_id;
END;

CREATE TRIGGER envelope_issue_publish_guard
AFTER INSERT ON envelope_issue_publish
BEGIN
  SELECT (CASE WHEN (
    SELECT NOT (
      (
        SELECT COUNT(*) FROM envelope_sent_document docs
        WHERE docs.envelope_id = command.envelope_id
          AND docs.commit_sha = command.commit_sha
      ) = command.document_count
      AND (
        SELECT COUNT(*) FROM recipient target
        WHERE target.envelope_id = command.envelope_id
      ) = command.recipient_count
      AND NOT EXISTS (
        SELECT 1 FROM recipient target
        WHERE target.envelope_id = command.envelope_id
          AND (
            target.role <> 'cc'
            OR target.status <> 'pending'
            OR target.routing_order <> 1
            OR target.capability_hash IS NOT NULL
            OR target.capability_expires_at IS NOT NULL
            OR target.capability_revoked_at IS NOT NULL
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM envelope_field field
        WHERE field.envelope_id = command.envelope_id
      )
    )
    FROM envelope_issue_command command
    WHERE command.actor_type = NEW.actor_type
      AND command.actor_id = NEW.actor_id
      AND command.idempotency_key = NEW.idempotency_key
  ) THEN RAISE(ABORT, 'envelope issue publish invariant failed') END);

  UPDATE envelope
  SET status = 'completed',
      sent_commit_sha = (
        SELECT command.commit_sha FROM envelope_issue_command command
        WHERE command.actor_type = NEW.actor_type
          AND command.actor_id = NEW.actor_id
          AND command.idempotency_key = NEW.idempotency_key
      ),
      updated_at = (
        SELECT command.issued_at FROM envelope_issue_command command
        WHERE command.actor_type = NEW.actor_type
          AND command.actor_id = NEW.actor_id
          AND command.idempotency_key = NEW.idempotency_key
      )
  WHERE id = (
        SELECT command.envelope_id FROM envelope_issue_command command
        WHERE command.actor_type = NEW.actor_type
          AND command.actor_id = NEW.actor_id
          AND command.idempotency_key = NEW.idempotency_key
      )
    AND status = 'draft'
    AND sent_commit_sha IS NULL
    AND repository_generation = (
        SELECT command.expected_generation FROM envelope_issue_command command
        WHERE command.actor_type = NEW.actor_type
          AND command.actor_id = NEW.actor_id
          AND command.idempotency_key = NEW.idempotency_key
      )
    AND repository_head = (
        SELECT command.commit_sha FROM envelope_issue_command command
        WHERE command.actor_type = NEW.actor_type
          AND command.actor_id = NEW.actor_id
          AND command.idempotency_key = NEW.idempotency_key
      )
    AND EXISTS (
      SELECT 1 FROM envelope_issue_command command
      JOIN audit_event previous ON previous.envelope_id = command.envelope_id
        AND previous.sequence = command.issue_audit_sequence - 1
        AND previous.event_hash = command.previous_audit_hash
      WHERE command.actor_type = NEW.actor_type
        AND command.actor_id = NEW.actor_id
        AND command.idempotency_key = NEW.idempotency_key
    )
    AND NOT EXISTS (
      SELECT 1 FROM envelope_issue_command command
      JOIN audit_event newer ON newer.envelope_id = command.envelope_id
        AND newer.sequence >= command.issue_audit_sequence
      WHERE command.actor_type = NEW.actor_type
        AND command.actor_id = NEW.actor_id
        AND command.idempotency_key = NEW.idempotency_key
    );

  SELECT (CASE
    WHEN changes() <> 1 THEN RAISE(ABORT, 'envelope issue publish conflict')
  END);

  INSERT INTO envelope_sent_document_set (
    envelope_id, commit_sha, document_set_hash, document_count, created_at
  ) SELECT command.envelope_id, command.commit_sha,
      command.document_set_hash, command.document_count, command.issued_at
    FROM envelope_issue_command command
    WHERE command.actor_type = NEW.actor_type
      AND command.actor_id = NEW.actor_id
      AND command.idempotency_key = NEW.idempotency_key;

  INSERT INTO audit_event (
    id, envelope_id, sequence, event_type, actor_type,
    actor_id, payload_json, previous_hash, event_hash, occurred_at, hash_version
  ) SELECT command.issue_audit_event_id, command.envelope_id,
      command.issue_audit_sequence, 'envelope.issued', command.actor_type, command.actor_id,
      command.issue_audit_payload_json, command.previous_audit_hash, command.issue_audit_event_hash,
      command.issued_at, 3
    FROM envelope_issue_command command
    WHERE command.actor_type = NEW.actor_type
      AND command.actor_id = NEW.actor_id
      AND command.idempotency_key = NEW.idempotency_key;

  INSERT INTO audit_event (
    id, envelope_id, sequence, event_type, actor_type,
    actor_id, payload_json, previous_hash, event_hash, occurred_at, hash_version
  ) SELECT command.completed_audit_event_id, command.envelope_id,
      command.completed_audit_sequence, 'envelope.completed', command.actor_type, command.actor_id,
      command.completed_audit_payload_json, command.issue_audit_event_hash,
      command.completed_audit_event_hash, command.issued_at, 3
    FROM envelope_issue_command command
    WHERE command.actor_type = NEW.actor_type
      AND command.actor_id = NEW.actor_id
      AND command.idempotency_key = NEW.idempotency_key;
END;
