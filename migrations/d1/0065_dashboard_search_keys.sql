-- Portable Unicode search keys for the dashboard worklist (#236).
-- Derived columns store locale-neutral NFC-normalized lowercase text computed
-- by the application so D1/SQLite and PostgreSQL match identically across
-- accented Latin, Japanese, mixed scripts, and Turkish dotted/dotless I.
ALTER TABLE envelope ADD COLUMN title_search TEXT COLLATE BINARY;
ALTER TABLE recipient ADD COLUMN name_search TEXT COLLATE BINARY;
ALTER TABLE recipient_signer_change_command ADD COLUMN new_name_search TEXT COLLATE BINARY;

-- Backfill printable ASCII rows immediately using locale-independent ASCII
-- lower(). Rows containing non-ASCII or control characters remain NULL so the
-- portable Unicode backfill computes canonical NFC case-folded keys without
-- relying on SQLite's ASCII-only lower().
UPDATE envelope
SET title_search = lower(title)
WHERE title_search IS NULL
  AND title NOT GLOB '*[^ -~]*';

UPDATE recipient
SET name_search = lower(name)
WHERE name_search IS NULL
  AND name NOT GLOB '*[^ -~]*';

-- Partial indexes keep bounded backfill discovery fast while shrinking to zero
-- once all pre-migration rows are populated.
CREATE INDEX envelope_title_search_backfill
  ON envelope(id)
  WHERE title_search IS NULL;

CREATE INDEX recipient_name_search_backfill
  ON recipient(id)
  WHERE name_search IS NULL;

-- Recreate the signer-change trigger so recipient.name_search stays atomically
-- synchronized whenever a signer hands the request to a replacement signer.
DROP TRIGGER IF EXISTS recipient_signer_change_command_publish;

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
      name_search = NEW.new_name_search,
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
