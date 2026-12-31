# One-way envelope issuance (`POST /api/v1/envelopes/{envelopeId}/issue`)

Date: 2026-12-31
Status: accepted

## Context

Some agreements and formal records (certificates, receipts, notices) are issued unilaterally by the
operating organization and need immutable completion evidence plus an optional PAdES B-B / B-T
instance seal, without requiring a counterparty signer or a manual internal approval click.

## Decision

Add `POST /api/v1/envelopes/{envelopeId}/issue` (`envelopes:send` scope, `Idempotency-Key`,
`expectedGeneration`, and optional `cc`-only `recipients`) to transition a committed, field-free
`draft` envelope directly to `completed` by atomically pinning the sent document set and appending
`envelope.issued` immediately followed by `envelope.completed` (same `user` or `agent` actor).
Keep completion artifact publication and PAdES sealing strictly asynchronous and unchanged: callers
wait for `envelope.completion_artifact_published` before requesting
`POST /api/v1/envelopes/{envelopeId}/pdf-seal`. See [envelope-model.md](../envelope-model.md) and
[completion-artifacts.md](../completion-artifacts.md) for the canonical contracts.

## Rejected alternatives

- **Allow operator API keys to call `POST /api/v1/recipient/approve`**: rejected because mixing
  operator authority into recipient decision endpoints would undermine recipient consent isolation.
- **Synchronous one-shot PAdES sealing inside `/issue`**: rejected because external seal providers
  and RFC 3161 TSAs require bounded asynchronous retries, independent validation, and immutable
  `completion_artifact_pdf` anchoring.
- **Customer-specific certificate or multi-tenant endpoints**: rejected to keep SignKit a generic,
  single-instance open-source core.

## Consequences

- Standard signing flows retain the exact existing invariant that `envelope.completed` must be
  anchored by a `recipient` actor and at least one actionable signer/approver.
- One-way issued envelopes flow through the existing completion manifest, executed PDF assembly,
  optional `cc` completion delivery, webhook delivery, and PAdES instance sealing pipelines.
- Rust CLI support for `/issue` is tracked separately in #363.
