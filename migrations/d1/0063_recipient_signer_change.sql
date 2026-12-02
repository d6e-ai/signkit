-- Signer change: a signer whom the sender allowed may hand the request to
-- someone else before opening the documents. The recipient row keeps its ID,
-- role, routing order, and fields; only its name, email, and capability change.
-- Existing rows keep 0, so no earlier request becomes changeable.
ALTER TABLE recipient ADD COLUMN signer_change_allowed INTEGER NOT NULL DEFAULT 0
  CONSTRAINT recipient_signer_change_allowed_valid CHECK (
    signer_change_allowed IN (0, 1)
    AND (signer_change_allowed = 0 OR role = 'signer')
  );

-- Append-only ledger. It is the only place that keeps the earlier signer's name
-- and email: the audit payload carries neither.
CREATE TABLE recipient_signer_change_command (
  id TEXT NOT NULL,
  envelope_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type = 'recipient'),
  actor_id TEXT NOT NULL CHECK (actor_id = recipient_id),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  routing_order INTEGER NOT NULL CHECK (routing_order BETWEEN 1 AND 1000),
  sent_commit_sha TEXT NOT NULL,
  previous_name TEXT NOT NULL,
  previous_email TEXT NOT NULL,
  new_name TEXT NOT NULL CHECK (length(new_name) BETWEEN 1 AND 200),
  new_email TEXT NOT NULL CHECK (
    length(new_email) BETWEEN 3 AND 320 AND new_email <> previous_email
  ),
  previous_capability_hash TEXT NOT NULL,
  new_capability_hash TEXT NOT NULL CHECK (new_capability_hash <> previous_capability_hash),
  capability_expires_at TEXT NOT NULL,
  sealed_capability TEXT NOT NULL,
  sealing_key_id TEXT NOT NULL,
  sealed_capability_sha256 TEXT NOT NULL,
  outbox_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  audit_event_id TEXT NOT NULL,
  audit_sequence INTEGER NOT NULL CHECK (audit_sequence > 1),
  previous_audit_hash TEXT NOT NULL,
  audit_event_hash TEXT NOT NULL,
  audit_payload_json TEXT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (previous_capability_hash),
  UNIQUE (new_capability_hash),
  UNIQUE (audit_event_id),
  FOREIGN KEY (envelope_id) REFERENCES envelope(id),
  FOREIGN KEY (recipient_id) REFERENCES recipient(id)
);

CREATE INDEX recipient_signer_change_command_recipient
  ON recipient_signer_change_command(recipient_id, audit_sequence);

-- The command insert is the single D1 compare-and-set boundary: any failed
-- predicate aborts the batch, so identity, capability, delivery, and audit
-- change together or not at all.
CREATE TRIGGER recipient_signer_change_command_publish
AFTER INSERT ON recipient_signer_change_command
BEGIN
  SELECT (CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM envelope
      WHERE id = NEW.envelope_id
        AND status IN ('sent', 'in_progress')
        AND sent_commit_sha = NEW.sent_commit_sha
        AND sent_commit_sha = repository_head
    )
    THEN RAISE(ABORT, 'signer change envelope not eligible')
  END);

  -- Only an unopened request moves on, and its deadline is never extended.
  SELECT (CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM recipient
      WHERE envelope_id = NEW.envelope_id
        AND id = NEW.recipient_id
        AND role = 'signer'
        AND status = 'pending'
        AND signer_change_allowed = 1
        AND routing_order = NEW.routing_order
        AND name = NEW.previous_name
        AND email = NEW.previous_email
        AND capability_hash = NEW.previous_capability_hash
        AND capability_revoked_at IS NULL
        AND capability_expires_at = NEW.capability_expires_at
        AND julianday(capability_expires_at) > julianday(NEW.updated_at)
    )
    THEN RAISE(ABORT, 'signer change recipient not eligible')
  END);

  -- MAX_SIGNER_CHANGES, counting the row being inserted.
  SELECT (CASE
    WHEN (
      SELECT COUNT(*) FROM recipient_signer_change_command
      WHERE recipient_id = NEW.recipient_id
    ) > 5
    THEN RAISE(ABORT, 'signer change limit reached')
  END);

  SELECT (CASE
    WHEN EXISTS (
      SELECT 1 FROM recipient
      WHERE envelope_id = NEW.envelope_id
        AND email = NEW.new_email
    )
    THEN RAISE(ABORT, 'signer change recipient conflict')
  END);

  -- A mail that settled after the command read its clock would otherwise look
  -- as if it had gone to the new signer.
  SELECT (CASE
    WHEN EXISTS (
      SELECT 1 FROM delivery_outbox
      WHERE envelope_id = NEW.envelope_id
        AND recipient_id = NEW.recipient_id
        AND (
          status IN ('processing', 'blocked')
          OR (delivered_at IS NOT NULL AND julianday(delivered_at) >= julianday(NEW.updated_at))
        )
    )
    THEN RAISE(ABORT, 'signer change delivery not settled')
  END);

  SELECT (CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM audit_event
      WHERE envelope_id = NEW.envelope_id
        AND sequence = NEW.audit_sequence - 1
        AND event_hash = NEW.previous_audit_hash
    ) OR EXISTS (
      SELECT 1 FROM audit_event
      WHERE envelope_id = NEW.envelope_id
        AND sequence >= NEW.audit_sequence
    )
    THEN RAISE(ABORT, 'signer change audit head conflict')
  END);

  UPDATE recipient_capability_issuance
  SET superseded_at = NEW.updated_at
  WHERE recipient_id = NEW.recipient_id
    AND capability_hash = NEW.previous_capability_hash;

  INSERT INTO recipient_capability_issuance (
    envelope_id, recipient_id, capability_hash, predecessor_capability_hash, issued_at
  ) VALUES (
    NEW.envelope_id, NEW.recipient_id, NEW.new_capability_hash,
    NEW.previous_capability_hash, NEW.updated_at
  );

  UPDATE recipient
  SET name = NEW.new_name,
      email = NEW.new_email,
      capability_hash = NEW.new_capability_hash,
      updated_at = NEW.updated_at
  WHERE id = NEW.recipient_id;

  UPDATE delivery_outbox
  SET status = 'failed',
      claim_token = NULL,
      locked_at = NULL,
      retryable = 0,
      sealed_capability = NULL,
      last_error = 'capability_superseded',
      updated_at = NEW.updated_at
  WHERE envelope_id = NEW.envelope_id
    AND recipient_id = NEW.recipient_id
    AND (status = 'pending' OR (status = 'failed' AND retryable = 1));

  INSERT INTO delivery_outbox (
    id, envelope_id, recipient_id, kind, status,
    capability_hash, reserved_capability_expires_at, sealed_capability,
    sealing_key_id, sealed_capability_sha256, available_at, attempts,
    created_at, updated_at, retryable
  ) VALUES (
    NEW.outbox_id, NEW.envelope_id, NEW.recipient_id,
    'recipient_invitation', 'pending', NEW.new_capability_hash,
    NEW.capability_expires_at, NEW.sealed_capability,
    NEW.sealing_key_id, NEW.sealed_capability_sha256, NEW.updated_at, 0,
    NEW.updated_at, NEW.updated_at, 1
  );

  INSERT INTO audit_event (
    id, envelope_id, sequence, event_type, actor_type,
    actor_id, payload_json, previous_hash, event_hash, occurred_at, hash_version
  ) VALUES (
    NEW.audit_event_id, NEW.envelope_id, NEW.audit_sequence,
    'recipient.signer_changed', NEW.actor_type, NEW.actor_id,
    NEW.audit_payload_json, NEW.previous_audit_hash, NEW.audit_event_hash,
    NEW.updated_at, 3
  );

  UPDATE envelope
  SET updated_at = NEW.updated_at
  WHERE id = NEW.envelope_id;
END;
