# PDF sealing

The provider and validator transports, durable job store, runtime-neutral orchestration, atomic
D1/PostgreSQL publication, fail-closed Node/Cloudflare runtime configuration, protected scheduled
drain, explicit request/status/download API, and Rust CLI commands are implemented; operators use them from the d6e console. The
drain processes only jobs created by the explicit request transaction.

## Boundary and terminology

The current completion PDF is the executed agreement: the immutable sent document set, signed field
values drawn at frozen coordinates, and the evidence appendix. It remains the source of truth even
when sealing is enabled.

A **sealed PDF** is a separate immutable artifact that adds an invisible PAdES signature over that
completed PDF. The signer is the configured SignKit **instance**, not an envelope recipient. The
seal does not upgrade typed, drawn, approved, or viewed recipient decisions into certificate-backed
recipient signatures, and certificate identity is never inferred from recipient email, name, or
authentication claims.

The initial seal is an invisible **approval signature**, not a PDF certification signature. It is
deliberately non-DocMDP: its signature dictionary has no certification-signature `/Reference` entry
with `/TransformMethod /DocMDP`, the document catalogue has no `/Perms /DocMDP` entry for it, and
SignKit does not attach an allowed-change policy to the seal. “Instance seal” must not be shortened
to “certification signature” in API names, storage names, audit events, logs, or product copy.

Sealing adds cryptographic evidence; it does not decide legal effect. Product copy must not describe
B-B, B-T, or their certificate as an advanced or qualified signature without a separate, explicit
qualification result from an appropriate trust and identity design. For the Japanese Electronic
Signatures Act Article 2(1) and Article 3 mapping, configuration claims, and open legal questions,
see [Japan e-signature assessment](japan-esignature-legal-assessment.md).

## Profiles

The initial profile vocabulary is exactly `pades-b-b` and `pades-b-t`.

| Requested profile | Required result                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pades-b-b`       | An `ETSI.CAdES.detached` CMS signature, complete source-covering `ByteRange`, protected signer certificate, and valid certificate path under the configured policy. |
| `pades-b-t`       | Every B-B property plus a verified RFC 3161 signature time-stamp trusted under the configured TSA policy.                                                           |

The request and durable result carry separate `requestedProfile` and `achievedProfile` values. A B-T
operation is successful only when `achievedProfile` is B-T. A TSA timeout, rejection, invalid token,
wrong policy, wrong imprint, or untrusted TSA never publishes a B-B result for that request.

B-LT and B-LTA are outside the current product boundary. B-LT requires complete certificate and
revocation values in the PDF Document Security Store. B-LTA additionally requires a document
time-stamp and an operational renewal schedule before algorithms, certificates, or previous
time-stamps cease to be trustworthy. SignKit does not relabel B-T as LT/LTA or mutate its immutable
publication; a future extension must publish a separately versioned derived artifact and, for B-LTA,
operate durable renewal and escalation for the artifact's full retention lifetime. The extension
requires a new product decision and matching lifecycle design before any stronger profile is
advertised.

## Artifact and publication flow

Sealing is a durable reconciliation step after `completion_artifact_pdf` exists. It is never added
to the recipient sign/approve transaction.

1. Resolve one immutable source PDF pointer and independently verify its object key, byte length,
   and SHA-256.
2. Freeze the requested profile and public policy identifiers: source PDF digest, expected signer
   certificate digest, seal-provider policy ID, TSA policy ID and trust-bundle digest when
   applicable, and validation-policy version.
3. Submit the bounded source stream to the seal provider under a stable, opaque operation ID.
   Reusing that ID with identical input returns the same operation; reusing it with different input
   is a conflict.
4. Poll a submitted operation rather than keeping a Worker invocation open for an unbounded signing
   or TSA request. An ambiguous transport failure is resolved by reading the same operation ID.
5. Before publication, independently validate the returned PDF against the frozen source and policy.
   In particular, the output must retain the exact source bytes as its prefix and add only a valid
   incremental update, the `ByteRange` must cover the signed revision except `/Contents`, and the
   CMS, signer certificate, profile, and optional time-stamp must all verify.
6. Write the bounded result and validation report as immutable, content-addressed objects. Publish
   their pointers, the durable command receipt, job state, and a chained
   `envelope.pdf_seal_published` audit event atomically in D1 or PostgreSQL.

Provider output is not deterministic because certificates and time-stamps can vary. Safe replay
therefore depends on the durable operation ID and provider receipt, not on rebuilding the same bytes
from scratch. Provider authentication material, internal object keys, and signing-key references are
never exposed through public status, logs, webhooks, or errors.

## State and failure semantics

The instance API exposes this state as `pdfSeal.status`; it does not introduce a `pdfCertification`
resource. The state machine is explicit:

- `disabled`: this instance has no valid seal policy or runtime provider;
- `not_requested`: a completion PDF exists, but no seal was requested;
- `pending`: a durable request exists and is eligible for work or retry;
- `processing`: a bounded lease owns the current attempt;
- `failed`: processing stopped with an operator-safe error code and retryability signal; and
- `published`: one verified sealed-PDF pointer is immutable for the request.

The persistence layer follows the existing bounded-claim pattern: stable ordering, unique claim
tokens, lease expiry and reclaim, a monotonic attempt sequence, a separate consecutive-failure
budget, exponential backoff, evidence-checked command replay, and no provider call inside a database
transaction. D1 claims rows with one `UPDATE … RETURNING` statement so reusing a token and timestamp
cannot return an earlier claim. PostgreSQL uses `FOR UPDATE SKIP LOCKED` and returns only the rows
changed by the same claim transaction.

The internal durable state separates the coarse job `status` from its `nextAction` so a process
crash cannot erase which idempotent remote operation must be reconciled:

| Status              | Next action      | Durable evidence required                                                         |
| ------------------- | ---------------- | --------------------------------------------------------------------------------- |
| `pending`           | `submit`         | Frozen source and policy tuple; no provider receipt                               |
| `pending`           | `recover_submit` | Same tuple and operation ID after an ambiguous submit; still no receipt           |
| `pending`           | `poll_provider`  | Exact provider receipt                                                            |
| `pending`           | `validate`       | Receipt plus sealed object key, digest, size, and exact achieved profile          |
| `processing`        | Any non-publish  | The same evidence plus a bounded lease and incremented attempt number             |
| `failed`            | Preserved action | Operator-safe error code and retryability; no URL, body, secret, or raw message   |
| `publication_ready` | `publish`        | Validator receipt, structured valid checks, and immutable validation-report tuple |

One row is allowed for each immutable `completion_artifact_pdf`. Enqueue requires its persisted
object key, digest, and generated byte size to exactly match the frozen source tuple. Rows created
before byte-size attestation have `NULL` size and remain readable, but fail closed for sealing; a
replay never guesses or backfills their size. The job, provider operation, and validation
identifiers are stable UUIDv7 values; lease tokens and remote receipts remain opaque. Every lease
outcome appends an immutable attempt row whose start time is the exact persisted lease time. Its
monotonic attempt number is evidence, not a retry budget. Successful checkpoints reset the
consecutive retry-failure counter; retry delay is derived from that counter, capped at one hour, and
the eighth consecutive retryable failure is terminal. D1 batches each CAS transition and its attempt
insert in one transaction; PostgreSQL locks the job row and performs the same transition and insert
in one transaction.

The runtime-neutral orchestrator advances an existing durable row through submit recovery, provider
polling, immutable sealed-object persistence, independent validation, and immutable
validation-report persistence. Every stored object is re-opened and re-hashed before the job becomes
`publication_ready`. Runtime configuration and the protected bounded drain support D1/R2 and
PostgreSQL/S3 deployments and fail closed when a configured durable dependency is absent.

### Explicit request and status API

`GET /api/v1/envelopes/{envelopeId}/pdf-seal` requires `envelopes:read` for API keys. `POST` on the
same resource requires `envelopes:send`, a bounded strict JSON body naming `pades-b-b` or
`pades-b-t`, and an opaque `Idempotency-Key`. The requested profile must equal the instance policy.
The request transaction freezes the exact published completion-PDF object key, digest, byte size,
certificate digest, profile, seal policy, validation policy, and optional TSA tuple while creating
the job. Public responses omit the object key, provider and validator receipts, lease tokens, and
audit identifiers or hashes.

The immutable request command is keyed by actor type, actor ID, and idempotency key. An exact replay
returns the original job identifiers; reuse for another envelope or profile conflicts. A separate
key racing for the same envelope resolves to the single existing request and never creates a second
provider operation. D1 creates the receipt and job through one trigger-backed insert; PostgreSQL
locks and publishes both in one transaction. A completion PDF without byte-size attestation fails
closed. Neither completion publication nor the scheduled drain discovers or creates a seal job, so
enabling a policy later never rewrites the history of an older envelope.

### Sealed PDF download

`GET /api/v1/envelopes/{envelopeId}/pdf-seal/pdf` requires `envelopes:read` and serves only a seal
that crossed the atomic publication boundary below. SQL publication is authoritative, but each
download also revalidates the frozen publication tuple and validation evidence, derives the only
permitted object key, compares object metadata, and reads the exact declared byte count before
recomputing SHA-256. Any drift fails closed with an RFC 9457 `503`; an envelope without a published
seal returns `404`. Successful responses are private, non-cacheable `application/pdf` attachments
and never expose object keys, provider receipts, audit hashes, or signing credentials.

### Publication persistence boundary

`PdfSealPublicationStore` is the atomic D1/PostgreSQL boundary that promotes an already
`publication_ready`/`publish` job into one immutable publication pointer. Discovery finds
`publication_ready` jobs lacking a publication row; `publishPdfSeal` accepts the exact frozen
job/evidence tuple plus an audit anchor, payload, and hash the caller re-read and re-hashed
immediately beforehand, and returns `published`, `replayed`, `stale`, or `integrity_error` — no
provider or validator call runs inside the store transaction, and none is made by the store at all.
`pdf_seal_job` is never mutated by publication: discovery excludes an envelope that already has a
publication row, and the public seal state is derived from that row's presence rather than from
`pdf_seal_job.status`. The transaction rechecks the job's exact frozen/evidence tuple, that the
envelope is still `completed` with an unchanged source `completion_artifact_pdf` row, and that the
supplied audit anchor is still the current head, before inserting the publication pointer, appending
a chained `envelope.pdf_seal_published` system audit event, and persisting a durable command receipt
for evidence-checked replay — all atomically. D1 uses an `AFTER INSERT` trigger on the command table
so a failed predicate rolls the command, pointer, and audit event back together, following the
existing completion-artifact-publication trigger pattern. PostgreSQL locks the envelope then the job
row and performs the same checks and inserts in one transaction. Object keys and provider/validator
receipts stay internal to the store and are never copied into an audit payload or a public DTO. The
application drain wires the orchestrator's `publication_ready` output through this store. It
re-reads the durable job after independently reading and hashing the source PDF, sealed PDF, and
validation report, then prepares and hashes a secret-free audit payload immediately before calling
the atomic store. It never discovers completion PDFs or creates jobs, preserving the explicit
request and no-automatic-backfill boundary. Both the publication pointer and durable replay receipt
reject updates and deletes at the database boundary; publication evidence is append-only after the
atomic transaction commits. The orphan collector treats every sealed PDF and validation report
referenced by a durable seal job as live, including pre-publication and failed jobs, so its 24-hour
sweep cannot erase evidence that is still needed for retry or operator diagnosis.

Retryable failures include transport interruption, timeout, provider 5xx/rate limiting, an
explicitly temporary key or HSM outage, and validation-service unavailability. Permanent or
integrity failures include a missing or different source, operation-ID reuse with different input,
unsupported algorithms, the wrong certificate or profile, certificate policy rejection, an invalid
CMS/byte range, and an invalid or policy-mismatched time-stamp. Exhaustion makes a retryable failure
terminal without relabelling an unverified artifact as published.

If a future instance policy makes sealing required, completion delivery waits for `published`;
failure must remain visible to an operator. An optional policy may continue to deliver the original
visual PDF, but it must not label that attachment as instance-sealed.

## Key, certificate, and TSA trust

SignKit stores only public policy metadata and opaque provider references. Private keys and PKCS#12
passwords must not enter application SQL, D1, R2/S3, Git, release assets, audit payloads, logs, or
Worker secrets. The seal provider holds or delegates the signing operation to a PKCS#11 HSM, KMS,
Cloud Signature Consortium service, or equivalent non-exportable key boundary.

Each operation pins the expected signer certificate SHA-256 and validation policy. A certificate
rotation creates a new policy generation for future operations; public certificate material needed
to validate old artifacts remains available. Definitive key loss or unknown key identifiers fail
permanently, while an explicitly temporary device outage may retry. Compromise requires certificate
revocation, policy retirement, and a new key; old artifacts are never rewritten silently.

The operator procedures for loss, planned rotation, revocation/expiry, TSA/provider/validator
outages, and post-recovery verification are in
[`../operations/pdf-sealing.md`](../operations/pdf-sealing.md).

For B-T, the seal provider and independent validator must check at least the RFC 3161 response
status, message imprint and hash OID, request nonce when present, TSA policy OID, token signature,
pinned TSA chain, and the relationship between `genTime` and the configured validation policy. As
required by [RFC 3161 section 2.3](https://www.rfc-editor.org/rfc/rfc3161.html#section-2.3), the TSA
signing certificate's Extended Key Usage extension must be critical and contain only
`id-kp-timeStamping`; an absent, non-critical, or multi-purpose EKU is rejected.

The time-stamp token must also bind the exact TSA signing certificate through an ESS certificate
identifier signed attribute. `SigningCertificate` with `ESSCertID` is accepted for SHA-1 only when
the configured algorithm policy still permits SHA-1. For every other certificate-hash algorithm,
`SigningCertificateV2` with `ESSCertIDv2` is required, as specified by
[RFC 5816 section 2.2.1](https://www.rfc-editor.org/rfc/rfc5816.html#section-2.2.1). The
identifier's certificate hash and any issuer/serial fields must match the certificate that verifies
the token signature, following the verification update in
[RFC 5816 section 2.2.2](https://www.rfc-editor.org/rfc/rfc5816.html#section-2.2.2). Missing,
malformed, mismatched, or policy-disallowed identifiers fail validation. Ambient operating-system or
TLS roots are not document-signing trust roots. TSA and revocation endpoints are static operator
configuration, never URLs supplied by an envelope or certificate without an explicit allowlist.

## Provider and deployment boundary

The instance API authorizes scheduling a seal request. The provider's key service authorizes the
private operation. Scheduling credentials can request a short-lived grant from the trusted
instruction issuer. The issuer loads the completion from an independently administered recipient and
publication plane. It verifies the audit chain and required #284 instructions, re-derives the
completion manifest and field digests, and binds the exact executed PDF to that manifest. By
default it accepts at least one actual signer and rejects versionless sends, approval-only
completions, one-way issuances, and evidence-summary PDFs. When the authority policy explicitly
opts in (`allowOneWayIssuance: true`), it also authorizes verified one-way issued envelopes
(`envelope.issued` immediately followed by `envelope.completed`, zero fields, and `cc`-only
recipients), binding the JWS `sentEventHash` claim to the verified `envelope.issued` event hash.
[Signing instructions](recipient-workflow.md#signing-instructions).

The issuer signs a grant for a specific issuer, audience, envelope, operation ID, completed evidence
digest, sent event hash, executed PDF digest and byte size, certificate and policy tuple. Grants use
compact ES256 JWS and expire after five minutes. The key service pins the issuer's verification key
and its own certificate and trust policy. It checks the grant again and hashes the bounded uploaded
bytes before reserving the operation durably and calling its non-exportable HSM/KMS or equivalent
provider-owned key. [JWS](https://www.rfc-editor.org/rfc/rfc7515),
[ES256](https://www.rfc-editor.org/rfc/rfc7518#section-3.4).

Mount `createPdfSealAuthorizationHandler` in the signing authority and
`createAuthorizedPdfSealSubmitHandler` inside the key service. Both authenticators scope the
scheduling credential to the configured audience. The authority checks envelope access for that
audience before reading its own publication pointers, bounded objects and underlying audit chain
through `createTrustedPdfSealCompletionReader`. Configure one audience per isolation scope. A shared
HTTPS front door can route to the issuer and key service with the same scoped scheduling credential.
Neither backend accepts that credential as permission to use a key. The
provider-owned PostgreSQL ledger uses `tools/pdf-seal-authority/postgres-schema.sql` outside the
SignKit database. Its unique keys reserve one operation per issuer, audience and envelope while the
grant is valid on the ledger clock. That admission authorizes the one execution. Exact replays read
the accepted operation. If a crash leaves a reservation without a receipt, reconcile at
the key service without re-invoking the key. Gate deployments must keep the key and its credential
exclusive to this ingress. Polling and result retrieval must be read-only with respect to key use.

For hosted operation, the organization controlling the recipient-capability ingress, immutable
publication store and ES256 key is the trusted instruction issuer. The certificate holder or its
contracted signing provider operates the key service and its replay ledger. The validator operates
the validation policy independently. In a self-hosted integration, a customer-operated instance can
schedule seals for artifacts rooted in that separately managed issuer's recipient and publication
plane. A completion created only in customer-controlled SQL and object storage is ineligible for
the independently managed key. Hash chaining alone cannot establish evidence provenance across
that administrative boundary. The issuer's store, provisioning and ingress credentials are managed
outside the customer instance. This trust profile requires a managed issuer and key service before
activation. [Provider operations](../operations/pdf-sealing.md).

The remote transport derives every endpoint from one configured HTTPS base URL. Provider responses
cannot redirect the application or supply a status or result URL. `POST
{base}/pdf-seal-authorizations/{operationId}` receives the envelope ID and complete frozen operation
reference as JSON, and responds with `{ "authorization": "<compact JWS>" }`. The application verifies
this grant before uploading bytes. `PUT {base}/authorized-pdf-seals/{operationId}` submits the source
with `X-SignKit-Envelope-Id` and `X-SignKit-Seal-Authorization`. `GET` on that URL reads status, and
`GET {base}/authorized-pdf-seals/{operationId}/result` reads the bounded result. Use the operation ID
as the idempotency key. Every operation response echoes the frozen source digest and size, exact requested profile,
signer-certificate digest, seal and validation policy identifiers, and the B-T TSA policy tuple. The
result requires an exact content length and SHA-256 and must achieve the requested profile;
redirects, changed metadata, profile substitution, and arbitrary response URLs fail closed.
Transport requests use manual redirect handling. Any 3xx or already-redirected response is rejected
as a permanent provider error and its body is cancelled before parsing; a submit remains ambiguous
because the original provider may already have accepted the stable operation ID. After submit
returns a provider receipt, every ordinary status and result request pins that receipt and rejects a
changed echo. A separate receipt-free status operation exists only to reconcile an ambiguous submit
outcome; its first valid receipt must be persisted before ordinary polling. A source-length failure
discovered while the PUT body is already being consumed is also ambiguous, because the provider may
have created the stable operation before the stream failed.

`PdfSealProvider` and the remote HTTPS adapter implement only this untrusted transport boundary. The
protected drain wires them to explicitly requested durable jobs, but provider success alone cannot
publish an artifact: the independent validator and atomic publication boundary still gate every
result.

The application port is named `PdfSealProvider`; `PdfCertificationProvider` and `Certifier` are
deliberately not used because both collide with PDF certification-signature and certificate-
authority terminology.

## Independent validator protocol

`PdfSealValidator` is a provider-neutral gate between untrusted provider output and atomic
publication. The protected drain wires the remote adapter without exposing a product capability; the
validator receipt and report remain pre-publication evidence until the atomic store succeeds.

One validation freezes a stable validation ID and seal operation ID together with both PDFs' exact
SHA-256 and byte length, requested profile, signer-certificate SHA-256, seal-policy ID,
validation-policy ID, and the B-T TSA policy/trust-bundle tuple. Its only endpoint is derived from
one credential-free HTTPS base URL: `PUT {base}/pdf-seal-validations/{validationId}`. The stable
validation ID is also the idempotency key. Repeating the ID with byte-identical PDFs and identical
frozen metadata must return the stored result (or safely repeat the pure validation); `409` is
reserved for reusing it with different input. A retry reopens both immutable objects because request
streams are single-use. Redirects are handled manually and any 3xx, redirected, or opaque-redirect
response fails permanently; a response cannot supply another URL.

The request media type is `application/vnd.signkit.pdf-seal-validation-v1`. Its bounded binary body
is the exact source PDF followed immediately by the exact sealed PDF. Frozen source and sealed
length headers delimit the frames without base64 or multipart buffering. The adapter rejects a short
or long frame while streaming; the remote validator must independently hash both frames, compare
their exact lengths and digests, and echo every frozen field. The source frame is capped by the
shared 32 MiB completion-PDF lifecycle bound, and deployment policy chooses a sealed-result bound no
larger than 64 MiB. B-B responses echo both TSA fields as explicit `null`; omission is an integrity
failure. JSON is requested with identity content encoding so transparent decompression cannot
invalidate its bounded byte accounting. A response is never accepted until both input frames reach
their exact expected lengths and close successfully; an early response, input read failure, or
deadline cancels the input readers and response body and cannot publish a validation result.

A successful JSON result is bounded to 64 KiB and must report the exact requested profile plus all
of these checks as true: exact source prefix, valid incremental update, complete `ByteRange`, valid
`ETSI.CAdES.detached` CMS, protected and digest-matching signer certificate, certificate path and
seal policy, invisible approval signature, no DocMDP transform/catalogue entry, and no bytes after
the signed revision. B-T additionally requires true RFC 3161 status, imprint, nonce-when-present,
policy, token signature, pinned path, critical time-stamping-only EKU, ESS certificate binding, and
`genTime` checks. B-B requires no timestamp result; B-T requires one. Profile substitution is an
integrity failure, never a downgrade.

An invalid document is a successful protocol response with one or more allowlisted failure codes; it
is not a retryable transport error. Only timeout, transport interruption, rate limiting, 5xx, and
validation-service unavailability retry. Authentication, request rejection, validation-ID conflict,
redirects, malformed or oversized responses, changed echoes, and integrity failures are permanent.
Errors contain only a stable code, retryability, and optional HTTP status: remote URLs, credentials,
response bodies, raw engine messages, certificate material, and provider key references never cross
the port.

The eventual runtime must configure a validator trust boundary independent of the signing provider,
read both immutable objects with their existing digest/size checks, persist the structured result,
then re-read and re-hash the exact sealed object immediately before publishing its pointer. None of
that wiring is part of this slice.

| Runtime            | Initial support                                                                                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node/Docker        | Remote HTTPS seal provider and independent validator, which may be separately deployed alongside the app. A subprocess or key file in the app container is not the portable contract.               |
| Cloudflare Workers | Remote HTTPS seal provider and remote independent validator only. No certificate private key or PKCS#12 bundle in Worker secrets; D1/R2 retain only jobs, public metadata, and immutable artifacts. |
| Vercel             | Unspecified until its deployment profile becomes supported; it must use the same provider and validator contracts rather than divergent in-process implementations.                                 |

Cloudflare processing starts at concurrency one and streams the source where possible. Returned
bytes and all validation inputs remain bounded. Before each external call the orchestrator fully
reads and hashes the immutable object, then reopens a fresh stream for the call; this intentionally
trades one bounded in-memory verification buffer for independent object-store evidence. The provider
should return quickly with an operation receipt and perform slow HSM, TSA, or validation work
asynchronously.

## Verification gate

Before any profile appears in runtime capabilities, representative B-B and B-T fixtures must pass
both the European Commission's EU DSS validator and pyHanko under explicit trust roots and a fixed
validation policy. The conformance matrix records exact tool versions and includes at least:

- valid B-B and B-T output, including source-prefix and complete-byte-range checks;
- modified source content, audit appendix, `ByteRange`, CMS value, and signer certificate;
- timestamp wrong imprint, nonce, policy, trust root, signature, non-critical/multi-purpose TSA EKU,
  or missing/mismatched ESS certificate binding;
- a DocMDP `/Reference` transform, catalogue `/Perms /DocMDP` entry, or claimed allowed-change
  policy on the initial approval seal;
- expired and revoked signer/TSA certificates at the applicable validation time;
- bytes appended after the sealing revision;
- provider replay, ambiguous response loss, validation outage, and certificate rotation; and
- identical D1/PostgreSQL job, receipt, pointer, and audit outcomes.

EU DSS and pyHanko are independent conformance checks; neither the signing provider's success
response nor a PDF viewer's badge is proof of profile compliance. Test certificates and keys are
fixture-only and must be unmistakably unrelated to any deployment certificate.

## Source bound and legacy behavior

The former generation/read mismatch is resolved. Executed-PDF generation, private and public
completion downloads, and completion-evidence reads now share the 32 MiB
`MAX_PUBLISHED_COMPLETION_PDF_BYTES` lifecycle bound. Before invoking the provider, the sealing
runtime verifies the immutable object's recorded length and SHA-256 under that same source bound.
The remote provider adapter independently enforces the attested stream length; its separately
configured result bound caps the full PDF after the incremental sealing update.

Envelopes completed before sealing support remain `not_requested`. There is no automatic historical
sealing: applying a current certificate or time-stamp later could otherwise be mistaken for evidence
that existed at the original completion time. A future explicit backfill preserves and reports both
`completedAt` and the later certificate/time-stamp time.

Publication, reachability, protected request/status/download surfaces, runtime configuration, and
operations are specified above. Integration instructions are in the [API guide](../api.md),
[CLI guide](../cli.md), and [sealing runbook](../operations/pdf-sealing.md); they are not future
implementation plans.
