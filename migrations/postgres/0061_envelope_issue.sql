-- One-way envelope issuance (draft -> completed) without counterparty signers
-- or approvers. PostgreSQL stores the durable idempotency receipt alongside
-- atomic transactional publication of sent documents, optional CC recipients,
-- status transition, and the two hash-chained audit events (`envelope.issued`
-- followed immediately by `envelope.completed`).

CREATE TABLE envelope_issue_command (
  envelope_id text NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'agent')),
  actor_id text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  expected_generation integer NOT NULL CHECK (expected_generation > 0),
  commit_sha text NOT NULL,
  document_set_hash text NOT NULL,
  document_count integer NOT NULL CHECK (document_count BETWEEN 1 AND 20),
  sent_documents_json text NOT NULL,
  recipient_count integer NOT NULL CHECK (recipient_count BETWEEN 0 AND 50),
  recipients_json text NOT NULL,
  issued_at timestamptz NOT NULL,
  previous_audit_hash text NOT NULL,
  issue_audit_event_id text NOT NULL,
  issue_audit_sequence bigint NOT NULL CHECK (issue_audit_sequence > 1),
  issue_audit_event_hash text NOT NULL,
  issue_audit_payload_json text NOT NULL,
  completed_audit_event_id text NOT NULL,
  completed_audit_sequence bigint NOT NULL CHECK (
    completed_audit_sequence = issue_audit_sequence + 1
  ),
  completed_audit_event_hash text NOT NULL,
  completed_audit_payload_json text NOT NULL,
  PRIMARY KEY (actor_type, actor_id, idempotency_key),
  UNIQUE (issue_audit_event_id),
  UNIQUE (completed_audit_event_id),
  FOREIGN KEY (envelope_id) REFERENCES envelope(id),
  FOREIGN KEY (issue_audit_event_id) REFERENCES audit_event(id),
  FOREIGN KEY (completed_audit_event_id) REFERENCES audit_event(id),
  CONSTRAINT envelope_issue_command_commit_sha CHECK (
    commit_sha ~ '^[0-9a-f]{40}$'
  ),
  CONSTRAINT envelope_issue_command_docset_hash CHECK (
    document_set_hash ~ '^[0-9a-f]{64}$'
  )
);

CREATE INDEX envelope_issue_command_envelope
  ON envelope_issue_command(envelope_id, issued_at DESC);
