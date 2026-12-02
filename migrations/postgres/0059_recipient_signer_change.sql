-- PostgreSQL parity for migrations/d1/0063_recipient_signer_change.sql. The
-- store performs the D1 trigger's predicates and writes in one transaction.
ALTER TABLE recipient ADD COLUMN signer_change_allowed boolean NOT NULL DEFAULT false;

ALTER TABLE recipient ADD CONSTRAINT recipient_signer_change_allowed_valid CHECK (
  NOT signer_change_allowed OR role = 'signer'
);

-- Append-only ledger. It is the only place that keeps the earlier signer's name
-- and email: the audit payload carries neither.
CREATE TABLE recipient_signer_change_command (
  id text NOT NULL,
  envelope_id text NOT NULL,
  recipient_id text NOT NULL,
  actor_type text NOT NULL CHECK (actor_type = 'recipient'),
  actor_id text NOT NULL CHECK (actor_id = recipient_id),
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  routing_order integer NOT NULL CHECK (routing_order BETWEEN 1 AND 1000),
  sent_commit_sha text NOT NULL,
  previous_name text NOT NULL,
  previous_email text NOT NULL,
  new_name text NOT NULL CHECK (char_length(new_name) BETWEEN 1 AND 200),
  new_email text NOT NULL CHECK (
    char_length(new_email) BETWEEN 3 AND 320 AND new_email <> previous_email
  ),
  previous_capability_hash text NOT NULL,
  new_capability_hash text NOT NULL CHECK (new_capability_hash <> previous_capability_hash),
  capability_expires_at timestamptz NOT NULL,
  sealed_capability text NOT NULL,
  sealing_key_id text NOT NULL,
  sealed_capability_sha256 text NOT NULL,
  outbox_id text NOT NULL,
  updated_at timestamptz NOT NULL,
  audit_event_id text NOT NULL,
  audit_sequence bigint NOT NULL CHECK (audit_sequence > 1),
  previous_audit_hash text NOT NULL,
  audit_event_hash text NOT NULL,
  audit_payload_json text NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (previous_capability_hash),
  UNIQUE (new_capability_hash),
  UNIQUE (audit_event_id),
  FOREIGN KEY (envelope_id) REFERENCES envelope(id),
  FOREIGN KEY (recipient_id) REFERENCES recipient(id)
);

CREATE INDEX recipient_signer_change_command_recipient
  ON recipient_signer_change_command(recipient_id, audit_sequence);
