# Signer change

A signer who lacks the authority to sign may hand the request to someone else in their
organization. The sender decides per signer whether this is possible. It is off by default.

## Permission

A ready recipient may carry `allowSignerChange: true`, accepted only for the `signer` role and
advertised as `readiness.signerChange: true` in system capabilities. `false` and an absent key are
the same request: the key enters the canonical ready request only when true, so fingerprints and
receipts of requests without it stay byte-identical to earlier releases. It is stored in
`recipient.signer_change_allowed`, and existing rows keep no permission. Reopen preserves it with
the rest of the recipient row.

## Command

`POST /api/v1/signing/signer-change` (same-origin session) and
`POST /api/v1/recipient/signer-change` (explicit recipient bearer) take `envelopeId`, `recipientId`,
`name`, and `email`, with a required `Idempotency-Key`. Possession of the live capability is the
authority, as for decline and sign. The command is accepted only while all of these hold, rechecked
at the write:

- the envelope is `sent` or `in_progress`, and the capability is live, unexpired, and released;
- the recipient is a `signer` with permission and is still `pending`;
- fewer than five changes were made for this recipient;
- the address does not already belong to a recipient of this envelope, including the current signer;
- no invitation delivery for the recipient is in flight, and every delivered one is earlier than the
  change, so delivery times tell which signer each mail went to.

Publication changes all of the following together, or nothing: the recipient's name and email, its
capability, its invitation delivery, the issuance ledger, the command ledger, and one audit event.
D1 does this behind one command insert and a rollback-on-failed-predicate trigger. PostgreSQL locks
the envelope, its recipients, and the recipient's outbox rows in that order.

The recipient row keeps its ID, role, locale, routing order, fields, and
[signature display name](envelope-model.md#signature-display-name). The expiry is carried over, so
handing a request on never extends the sender's deadline. The caller never receives the new
capability: it is sealed for delivery and mailed to the new signer, who may hand the request on
again within the limit.

Exact replay with the superseded capability and the same key returns the original receipt. Any other
use of the superseded capability finds nothing. The response writes no cookie, for the same reason
as [capability reissue](recipient-capability-reissue.md): a late response must not delete a session
that the replacement link has set.

## Views and evidence

Only an unopened request moves on. The signing page therefore asks an eligible signer to choose
between signing and asking someone else before it opens the workspace, and posts
`recipient.viewed` only after they choose to sign. The choice links the session-protected PDFs, so
the content can be read first. A `recipient.viewed` event thus always belongs to the person who went
on to sign, and first-view evidence keeps its single row per recipient.

`recipient.signer_changed` has actor type `recipient` and a payload of recipient ID, role, routing
order, sent commit, change ID, and time. It contains no name, address, or capability. The earlier
name and email are kept in the append-only `recipient_signer_change_command` ledger and returned to
operators as `signerChanges` on the envelope detail, where the recipient's own name and email are
those of the current signer. Completion evidence identifies recipients by ID and is unaffected.
SignKit does not verify that the new signer is authorized to sign.

Non-goals: changing a signer from the operator side, changing approvers or viewers, changing a
request that has been opened, and notifying the sender by email. Webhooks deliver the audit event.
