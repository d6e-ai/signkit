# Japanese Electronic Signatures Act (Article 2 and Article 3) assessment

Status: reviewable legal and technical record for Japan's Act on Electronic Signatures and
Certification Business (電子署名及び認証業務に関する法律). This document maps SignKit's
implemented signing configurations and exportable evidence to Article 2(1) and Article 3, reviews
product wording, provides representative evidence samples from tested configurations, and records
supported claims alongside open legal questions for qualified Japanese counsel.

Technical verification (hash chains, PAdES B-B/B-T validation, and independent conformance checks)
is distinct from legal effect. Nothing in this specification constitutes legal advice or a final
determination that any deployment satisfies Article 2(1) or Article 3 without counsel review of the
actual operating entity, certificate policy, authentication controls, and customer workflow.

Primary external references:

- Digital Agency guidance on electronic signatures (including the July 17, 2020 Article 2(1) Q&A and
  September 4, 2020 Article 3 Q&A originally issued jointly by MIC, MOJ, and METI, and the
  January 9, 2024 Digital Agency / MOJ revised Article 3 Q&A):
  [digital.go.jp/policies/digitalsign](https://www.digital.go.jp/policies/digitalsign)
- Grey Zone Elimination System (グレーゾーン解消制度) published responses:
  [digital.go.jp/policies/digitalsign_grayzone](https://www.digital.go.jp/policies/digitalsign_grayzone)

Related SignKit specifications:

- [Signing instructions](recipient-workflow.md#signing-instructions)
- [Signer change](recipient-signer-change.md)
- [Completion artifacts](completion-artifacts.md) and
  [executed agreement PDF](executed-agreement-pdf.md)
- [PDF sealing](pdf-sealing.md), [PAdES conformance](pades-conformance.md), and
  [PDF sealing operations](../operations/pdf-sealing.md)
- [Authorization and instance administration](authorization-and-instance-administration.md)

## Implemented state versus roadmap

Per the repository rule that specifications must never present planned work as shipped, the
following boundary applies to the current codebase:

| Capability                                                               | Current status in codebase                                                                                                                                                                            |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Versioned signer instruction bound to exact sent PDFs (`#284`)           | **Shipped** (`src/lib/domain/signing-instruction.ts`, `signing-instruction-evidence.ts`)                                                                                                              |
| Instruction-authorized provider-key boundary and replay ledger (`#285`)  | **Shipped** (`pdf-seal-authorization-issuer.ts`, `authorized-pdf-seal-provider.ts`, `tools/pdf-seal-authority`)                                                                                       |
| Explicit operator-requested PAdES instance seal API and drain            | **Shipped** (`POST/GET /api/v1/envelopes/{id}/pdf-seal`, `GET .../pdf-seal/pdf`); app ports support `pades-b-b` and `pades-b-t`; bundled Cloudflare gateway/engine/validator enforce `pades-b-b` only |
| Automatic provider-key PAdES signing and delivery after consent (`#286`) | **Not shipped** (sealing currently requires an explicit operator/API request)                                                                                                                         |
| Configurable signing-time recipient re-authentication (`#287`)           | **Not shipped** (recipients currently authenticate only by email-delivered capability URL or bearer token)                                                                                            |
| Independently retained signing evidence and audit checkpoints (`#288`)   | **Not shipped** (completion evidence resides in the instance DB/object store; provider replay ledger holds seal admission metadata only)                                                              |
| Signer-held certificate signatures (`#289`)                              | **Not shipped**                                                                                                                                                                                       |
| Long-term validation profiles (`pades-b-lt`, `pades-b-lta`)              | **Out of current product boundary**                                                                                                                                                                   |

## Service review record and deployment boundaries

Deployment-specific legal entity names, domains, account identifiers, certificate distinguished
names, and key ARNs are intentionally excluded from repository documentation and must be recorded in
the deployment's external legal review dossier before making service-level legal claims.

| Review dimension                | Implemented design and operational boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Service operator                | For a **hosted** service, the legal entity operating the recipient-capability ingress, immutable completion publication store, ES256 instruction issuer key, and signing authority controls. For a **self-hosted** deployment, the deploying organization operates SignKit and any connected signing infrastructure.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Certificate holder              | The legal entity named as subject of the configured leaf X.509 certificate (`SEAL_CERTIFICATE_DER`). The certificate identifies the signing service or instance organization, **never** an individual envelope recipient. Leaf certificates require RSA 2048/3072/4096 keys with `digitalSignature` and `contentCommitment` key usage, pinned by DER SHA-256 across issuer, gateway, validator, and SignKit.                                                                                                                                                                                                                                                                                                                                 |
| Operator authentication         | Verified `d6e-auth` RS256 access tokens (`exp`, `iss`, `aud` bound to `D6E_AUTH_CLIENT_ID`) re-checked on every request against active local `instance_member` rows, or scoped owner-bound API keys (`envelopes:read`, `drafts:write`, `envelopes:send`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Recipient authentication        | Possession of an envelope-scoped opaque capability token (`skr1_...`) delivered by email and stored only as a SHA-256 hash (`recipient.capability_hash`). Browser signing exchanges the link for a host-only `HttpOnly`, `Secure`, `SameSite=Lax` encrypted session cookie; the bearer recipient API (`/api/v1/recipient/**`, used by the `signkit recipient` CLI) accepts `Authorization: Bearer skr1_...` directly without cookie exchange. No MFA, OTP, passkey, or identity proofing is enforced at signing time (`#287` open).                                                                                                                                                                                                          |
| Key custody controls            | Private keys and PKCS#12 passwords never enter SignKit SQL, R2/S3, Git, audit payloads, logs, or app Worker secrets. The private engine (`tools/pdf-seal-authority/engine/seal_engine.py`) delegates CMS signing to a non-exportable backend: `aws-kms` (RSA `SIGN_VERIFY` with CloudTrail), `pkcs11-hsm` (dedicated self-hosted PKCS#11 HSM host), or `vercel-kms` (**self-hosted internal business use only**; prohibited for customer-facing services under Vercel's Public Beta Agreement).                                                                                                                                                                                                                                              |
| Authorization and replay gate   | The managed instruction issuer (`createPdfSealAuthorizationHandler`) reads completion state only from its own independently administered store, re-verifies the entire hash-chained audit log and every signer's `#284` instruction, and signs a 5-minute compact ES256 JWS grant (`typ: signkit-pdf-seal-authorization+json`). The key-service gate (`createAuthorizedPdfSealSubmitHandler`) verifies the grant, hashes bounded PDF bytes, records one strictly immutable admission per `(issuer, audience, envelope_id)` in a standalone provider-owned replay ledger (`provider_signing_replay`, plus forward-only `provider_signing_receipt` in the bundled D1 gateway), and invokes the signing key at most once with retries disabled. |
| Independent validation          | Every returned PDF must pass `PdfSealValidator` (`tools/pdf-seal-authority/validator/engine.py`) with internet access disabled and pinned trust roots before atomic SQL publication (`pdf_seal_publication` + `envelope.pdf_seal_published`). CI conformance (`tools/pades-conformance`) independently gates B-B and B-T fixtures against both EU DSS 6.5 and pyHanko.                                                                                                                                                                                                                                                                                                                                                                       |
| Hosted vs. self-hosted boundary | **Hosted**: the provider administers the recipient ingress, immutable publication plane, ES256 issuer key, key service, and replay ledger outside customer control, and separates the validator trust boundary. **Self-hosted**: a customer-controlled SignKit database and object store is **ineligible** for an independently managed provider signing key because hash chaining inside customer-controlled storage cannot prove evidence provenance across an administrative boundary. A self-hosted operator running its own HSM/KMS and validator controls both the application store and signing key and must disclose that single-administrator trust boundary in any legal assessment.                                               |

## Signing configuration matrix

| Configuration                                                                      | Status                                                                                                               | Signer / certificate identity                                               | Article 2(1) posture                                                                                                                                                                                                                                                                                                                                                                                                                                  | Article 3 posture                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Visual completion** (`executed-agreement-v1` + `signkit-completion-manifest-v1`) | Shipped                                                                                                              | None (no X.509 certificate or CMS signature)                                | **Does not satisfy Article 2(1)** on its own: records `#284` instructions and internal SHA-256 hash chains, but applies no cryptographic signature to the PDF that enables independent modification detection outside the instance database.                                                                                                                                                                                                          | **Not applicable** (Article 3 requires an Article 2(1) electronic signature). Usable as general evidentiary records under free evaluation of evidence (自由心証主義).                                                              |
| **Legacy instance seals** (pre-`#284` / bearer-only gate)                          | Retired for new requests; published seals read-only                                                                  | Instance / operator certificate                                             | **Not eligible for provider-key Article 2(1) claims**: legacy envelopes lack `#284` document-bound signing instructions, and legacy bearer-only routes are removed (`404`). Existing seals prove only instance-level PDF integrity after publication.                                                                                                                                                                                                 | **Not claimed**: lacks signer-bound instruction authorization, signing-time authentication, and external evidence checkpoints.                                                                                                     |
| **Provider-key PAdES signature** (`#284` + `#285` instruction-authorized gate)     | Partially shipped (explicit request, `pades-b-b` in bundled gateway; `#286`/`#287`/`#288` and live `pades-b-t` open) | Service operator / provider certificate (never the recipient's certificate) | **Candidate for legal review / Grey Zone inquiry** in a hosted deployment with independent provider custody: binds each signer's versioned `#284` instruction to the exact sent PDFs and enforces cryptographic modification detection via PAdES (`/ETSI.CAdES.detached`). Open gaps for review: manual operator trigger delay (`#286`), B-B lacks RFC 3161 trusted timestamp in the bundled gateway, and private CA vs. public/accredited CA policy. | **Not claimed in current release**: lacks configurable signing-time re-authentication (`#287`), independent external evidence retention (`#288`), and live B-T/LTV timestamping. Requires counsel review after `#286`–`#288` ship. |
| **Signer-held certificate signature** (`#289`)                                     | Not shipped                                                                                                          | Contracting party's own certificate                                         | **Not supported**. Must not be advertised or implied.                                                                                                                                                                                                                                                                                                                                                                                                 | **Not supported**. Must not be advertised or implied.                                                                                                                                                                              |

### One-way issued envelopes

`POST /api/v1/envelopes/{envelopeId}/issue` completes a draft that has no signer, approver, or field
([one-way issuance](envelope-model.md#one-way-issuance-post-apiv1envelopesenvelopeidissue)). Its
audit chain records `envelope.issued` followed immediately by `envelope.completed`, both for the
issuing `user` or `agent`. It contains no `recipient.signed` event and no `#284` instruction, and
the optional `cc` recipients only receive the completed document. The record therefore shows who
issued which documents and when; it does not show that any recipient reviewed, signed, or agreed to
them.

The signing authority refuses to seal such an envelope by default. An authority deployed with
`SEAL_ALLOW_ONE_WAY_ISSUANCE` set to `"true"` authorizes it after verifying the same audit chain and
artifacts, and binds the grant's `sentEventHash` to the `envelope.issued` event
([provider and deployment boundary](pdf-sealing.md#provider-and-deployment-boundary)). The seal then
rests on the issuing operator's request, not on a signer's instruction. Statements elsewhere in this
document about signer instructions apply to envelopes with signers.

## Article 2(1) mapping (attribution and modification detection)

Article 2(1) of Japan's Electronic Signatures Act defines an electronic signature as a measure
performed with respect to electromagnetic records that satisfies two statutory elements:

1. **Attribution (作成者による措置)**: the measure shows that the record was created by the person
   who performed it; and
2. **Modification detection (改変確認可能性)**: the measure enables verification of whether the
   record has been altered.

Under the July 17, 2020 Q&A on Article 2(1) jointly issued by MIC (総務省), MOJ (法務省), and METI
(経済産業省) and now published by Digital Agency, a cloud/witness-type (立会人型 / 事業者署名型)
electronic signature—where the service provider applies a cryptographic signature using the
provider's own signing key strictly upon the user's explicit instruction without the provider
interposing its own intent—can qualify as a measure taken by the user if the technical and
operational process ensures that the signature is generated solely according to the user's will.

### 1. Attribution mapped to implemented workflow and evidence

For envelopes sent under the current protocol (`signingInstructionVersion: 1`):

1. **Exact document set pinning at send (`envelope.sent`)**: the send transaction freezes immutable
   PDF bytes in object storage and records `documentSetHash`, `commitSha`, `readyAuditEventId`,
   `signingInstructionVersion: 1`, and each document's ordered `{ id, sha256, byteSize, pageCount }`
   in the hash-chained `envelope.sent` audit event (hash version 3). Document `kind` and `position`
   are pinned in the Git document-set manifest and carried into `signkit-completion-manifest-v1`.
2. **Explicit user-side signing instruction (`#284`)**: before submitting a signature, the recipient
   workspace displays the immutable version-1 consent statement (`src/lib/domain/signing-instruction.ts`):
   - `en`: `"I agree to sign this version of the documents electronically and instruct SignKit to apply my electronic signature to them."`
   - `ja`: `"この版の文書に電子署名することに同意し、SignKitに私の電子署名を付すよう指示します。"`
     Both the browser signing page and the bearer recipient API (`/api/v1/recipient/**`) submit
     `{ version: 1, locale, sentEventHash }` alongside field entries. Missing or mismatched
     instruction fields fail closed before any decision is written.
3. **Immutable recording in `recipient.signed`**: the signing transaction records
   `signingInstruction: { version: 1, locale, sentEventHash, textSha256, fieldGeneration }`, the
   recipient ID, routing order, `sentCommitSha`, `signedAt`, and the SHA-256 digest of every signed
   field value (`fields[].valueSha256`) in a single hash-chained `recipient.signed` audit event, and
   revokes the signing capability.
4. **Independent instruction verification at the signing boundary (`#285`)**:
   - `createTrustedPdfSealCompletionReader` loads the published manifest, PDF manifest, and audit
     chain from the authority's own independently administered store—never from caller-supplied
     payloads.
   - `issuePdfSealAuthorization` rebuilds `signkit-completion-manifest-v1`, verifies the entire
     SHA-256 audit chain from sequence 1 through `envelope.completed`, verifies every named signer's
     `#284` instruction against `envelope.sent` and `documentSetHash`, re-hashes every stored field
     value, verifies `artifactKind === 'executed-agreement-v1'` and `pdfSha256 === sourceSha256`,
     and rejects versionless sends, approval-only completions, evidence-summary PDFs, and, unless
     the authority opts in, [one-way issued envelopes](#one-way-issued-envelopes).
   - Only when every check passes does the issuer sign a 5-minute ES256 JWS grant bound to
     `issuer`, `audience`, `envelopeId`, `operationId`, `sourceSha256`, `sourceByteSize`,
     `evidenceSha256`, `sentEventHash`, `requestedProfile`, `signerCertificateSha256`,
     `sealPolicyId`, `validationPolicyId`, and optional TSA pins.
5. **Single-use key admission**: `createAuthorizedPdfSealSubmitHandler` verifies the ES256 grant
   against the pinned issuer public key, streams and hashes the exact bounded PDF bytes, records one
   permanent admission row per `(issuer, audience, envelope_id)` in the standalone provider-owned
   replay ledger (`provider_signing_replay`), and invokes the private signing engine once with
   retries disabled. Neither an operator nor the SignKit application can invoke the signing key with
   only a scheduling bearer token.

**Attribution caveats to disclose in legal review**:

- **Operator-triggered scheduling (`#286` open)**: currently an operator or API client with
  `envelopes:send` must explicitly call `POST /api/v1/envelopes/{envelopeId}/pdf-seal` after
  completion. Although the operator cannot alter the document, fields, or signing instructions—and
  the key gate rejects any modified PDF and any PDF a named signer did not instruct—there is an
  operational interval between recipient consent and seal creation until `#286` automates
  post-consent sealing.
- **Recipient authentication and bearer CLI scope (`#287` open)**: the signing instruction is
  authenticated by possession of the emailed capability token (either via browser session cookie or
  directly via `Authorization: Bearer skr1_...` on `/api/v1/recipient/**`), not by MFA or
  independent identity proofing.

### 2. Modification detection mapped to implemented workflow and evidence

1. **Deterministic executed PDF**: `executed-agreement-v1` imports the exact sent PDF pages (with
   active content such as `/Annots`, `/AA`, `/OpenAction`, JavaScript, and embedded files dropped),
   draws signed field values at frozen coordinates, and appends the completion evidence summary.
2. **Cryptographic PAdES signature**: `tools/pdf-seal-authority/engine/seal_engine.py` appends an
   invisible non-DocMDP approval signature (`SignKitInstanceSeal`, `/SubFilter /ETSI.CAdES.detached`)
   over the exact executed PDF bytes using a non-exportable RSA key (`RSASSA_PKCS1_V1_5_SHA_256`),
   verifies the returned signature against the leaf certificate public key before embedding, and
   embeds the leaf certificate and CA chain.
3. **Offline independent validation**: `tools/pdf-seal-authority/validator/engine.py` and
   `server.py` verify 12 explicit checks with network access disabled:
   - `sourcePrefixExact` (sealed PDF begins with the exact executed PDF bytes)
   - `incrementalUpdateValid` (single valid incremental revision ending in `%%EOF`, restricted object
     mutations)
   - `byteRangeComplete` (`ByteRange` covers the entire signed revision except `/Contents`)
   - `cmsSignatureValid` and `cmsSubFilter: "ETSI.CAdES.detached"` (checked via internal
     `cmsProfileValid` for SHA-256/384/512)
   - `signerCertificateProtected` and `signerCertificateDigestMatches` (pinned leaf DER SHA-256)
   - `certificatePathValid` (path validation against pinned CA roots)
   - `sealPolicyValid` (exact frozen policy IDs)
   - `invisibleApprovalSignature`, `docMdpAbsent`, and `noPostSealChanges` (no trailing bytes)
     For `pades-b-t`, the validator protocol and CI conformance gate (`tools/pades-conformance`, EU
     DSS 6.5 + pyHanko) additionally require verified RFC 3161 response status, message imprint, nonce
     when present, policy OID, token signature, pinned TSA chain, critical `id-kp-timeStamping`-only
     EKU, `SigningCertificateV2`/`ESSCertIDv2` binding, and `genTime` checks.
4. **Atomic publication and download verification**: SignKit publishes `pdf_seal_publication` and
   chains `envelope.pdf_seal_published` atomically; every download via
   `GET /api/v1/envelopes/{envelopeId}/pdf-seal/pdf` re-verifies the SQL publication tuple, object
   size, and SHA-256 before returning bytes.

**Modification-detection caveats to disclose in legal review**:

- **No trusted signing time in bundled B-B gateway**: `tools/pdf-seal-authority/gateway/index.ts`,
  `seal_engine.py`, and `validator/engine.py` currently enforce `pades-b-b` only. A B-B signature
  detects byte changes relative to the embedded signature but carries no RFC 3161 trusted timestamp.
- **No B-LT or B-LTA**: SignKit does not embed Document Security Store revocation data (B-LT) or
  perform long-term archival timestamp renewal (B-LTA). The offline validator runs with
  `allow_fetching=False` and `revocation_mode="soft-fail"` with no CRL/OCSP data loaded, so online
  revocation fetching is disabled and revocation status is not verified.
- **Visual completion alone**: without a published PAdES seal, SHA-256 digests and audit hash chains
  in `signkit-completion-manifest-v1` can detect accidental corruption or partial tampering, but
  cannot detect a full rewrite by an actor holding direct write access to the SignKit database and
  object store (`#288` open).

### 3. Summary package for legal review and Grey Zone Elimination System inquiry

If the hosted service operator submits a Grey Zone Elimination System (グレーゾーン解消制度)
inquiry regarding Article 2(1), the factual submission should specify:

1. **Operating entity and role separation**: legal entity operating the hosted SignKit instance,
   instruction issuer, signing gateway, HSM/KMS key backend (excluding `vercel-kms` for
   customer-facing service), and independent validator, plus administrative access boundaries.
2. **Certificate profile**: exact CA, certificate subject (operating entity), key algorithm and
   length, key usage (`digitalSignature`, `contentCommitment`), and whether a publicly trusted or
   private CA chain is distributed to relying parties.
3. **End-to-end user instruction flow**: sender commits immutable PDFs (`envelope.sent` with
   `documentSetHash` and `signingInstructionVersion: 1`) -> recipient opens capability link (or uses
   the recipient bearer API), reviews exact sent PDFs, fills fields, and explicitly confirms the
   immutable version-1 signing instruction -> `recipient.signed` records `textSha256`,
   `sentEventHash`, and field digests -> managed issuer independently verifies all signers'
   instructions and mints a 5-minute ES256 grant -> key gateway admits one immutable reservation per
   envelope and invokes the non-exportable key once to produce a PAdES signature -> independent
   validator verifies all structural and cryptographic checks before publication.
4. **Controls preventing provider-initiated signing**: the key gateway rejects any request lacking a
   valid ES256 grant from the isolated issuer; the issuer rejects any envelope missing verified
   `#284` instructions from every named signer or failing full audit-chain re-derivation; the
   provider replay ledger blocks duplicate or altered re-use per envelope. State whether the
   authority sets `SEAL_ALLOW_ONE_WAY_ISSUANCE`: with `"true"` it also seals
   [one-way issued envelopes](#one-way-issued-envelopes), which have no signer to instruct it.
5. **Exportable verification package**: executed agreement PDF (`GET .../pdf`), sealed PAdES PDF
   (`GET .../pdf-seal/pdf`), canonical JSON/Markdown completion manifest (`GET .../evidence`),
   public signer certificate chain, and independent validator result digests.
6. **Current release limitations**: explicit disclosure of whether `#286` (automatic post-consent
   sealing) and live `pades-b-t` RFC 3161 timestamping are active in the inquired service version.

## Article 3 assessment (presumption of authentic establishment)

Article 3 of the Electronic Signatures Act provides that an electromagnetic record is presumed to
have been authentically established (真正に成立したものと推定) when an electronic signature is
performed by the principal using codes and objects necessary to perform it that are properly
managed so that only the principal can perform it (本人による一定の電子署名 / 固有性の要件).

Following the September 4, 2020 Article 3 Q&A jointly issued by MIC (総務省), MOJ (法務省), and
METI (経済産業省) and the January 9, 2024 Digital Agency / MOJ revised Article 3 Q&A
(令和6年1月9日改定), assessing Article 3 for a provider-key service requires evaluating **both**
user-side authentication/identity assurance and provider-side process/key security together,
separately from Article 2(1). **SignKit does not currently claim that any shipped configuration
satisfies Article 3 presumption.**

### 1. User-side authentication (利用者側の認証)

- **Current implementation**: recipients access the signing workspace through an envelope-scoped
  opaque capability link (`skr1_...`) sent to the recipient email address configured by the sender
  (exchanged for a host-only `HttpOnly`, `Secure`, `SameSite=Lax` cookie in the browser, or sent
  directly as `Authorization: Bearer skr1_...` to `/api/v1/recipient/**` when using the
  `signkit recipient` CLI). The capability is hashed with SHA-256 at rest, bound to one envelope and
  recipient, expires at the envelope deadline, and is revoked upon signing, declining, reissue, or
  signer change.
- **Gap against Article 3 guidance**: single-factor possession of an email link (or bearer token
  extracted from it) is susceptible to mailbox compromise, email forwarding, or shared inbox access.
  The Article 3 Q&As emphasize sufficiently strong multi-factor authentication (such as
  password/passkey plus an independent factor like SMS/authenticator OTP or verified identity
  session) to satisfy the uniqueness (固有性) standard on the user side. Configurable signing-time
  re-authentication (`#287`) is not yet implemented.

### 2. Provider-side controls (事業者側のプロセス・鍵管理)

- **Implemented controls**:
  - Non-exportable signing keys (`aws-kms` or `pkcs11-hsm` for customer-facing deployments; private
    keys never enter SignKit).
  - Strict separation between application scheduling credentials and ES256 instruction-verification
    grants.
  - Standalone provider-owned replay ledger (`provider_signing_replay`, strictly immutable against
    updates and deletes in both D1 and PostgreSQL; plus `provider_signing_receipt` in the bundled D1
    gateway schema with guarded forward-only status/result transitions
    `pending -> processing -> succeeded | failed` and no deletes or metadata edits), enforcing one
    key execution per `(issuer, audience, envelope_id)` and recording `engine_request_id` for
    key-use audit correlation (AWS CloudTrail for `aws-kms`; structured signer key-use logs for
    `pkcs11-hsm` and `vercel-kms`).
  - Offline independent validator verifying all 12 structural/cryptographic invariants before
    publication.
  - Separate deployment credentials and account isolation options (`deploy-cloudflare.mjs`).
- **Remaining gaps**:
  - Independent external evidence retention and audit checkpoints outside the SignKit application
    database (`#288`) are not yet shipped.
  - Live RFC 3161 TSA integration (`pades-b-t`) is not yet wired into the bundled
    `tools/pdf-seal-authority` gateway/engine, and long-term B-LT/B-LTA lifecycle management is
    outside scope.
  - Publicly trusted CA certificate management, CRL/OCSP revocation verification, and formal
    third-party security/key-management audits are deployment-level responsibilities outside the
    repository.

### 3. Evidence of identity and actual signing intent

SignKit produces the following structured records for each completed envelope. The first two exist
only for envelopes with signers; a [one-way issued envelope](#one-way-issued-envelopes) has neither.

- **Pre-sign document review**: `recipient.viewed` records first view (and when `allowSignerChange`
  is enabled, only after the signer explicitly chooses to sign rather than hand off).
- **Explicit signing confirmation**: `recipient.signed` records the exact `signingInstruction`
  (`version: 1`, `locale`, `sentEventHash`, `textSha256`, `fieldGeneration`), timestamp `signedAt`,
  and SHA-256 digests of every field value across SignKit's five field types (`signature`,
  `initials`, `text`, `date` — including automatic signing dates configured with
  `dateMode: "signed_at"` and a frozen IANA `dateTimeZone` — and `checkbox`).
- **Canonical manifest and executed PDF**: `signkit-completion-manifest-v1` (JSON and Markdown) and
  the `executed-agreement-v1` PDF appendix export the verified audit proof, document digests,
  recipient decision event IDs/timestamps, and field value digests. Only the manifest also carries
  the `#284` signing instruction evidence; the PDF appendix does not print it, so keep the manifest
  with the PDF when that evidence is needed.
- **Privacy boundary of manifests and audit logs**: by design, SignKit excludes recipient names,
  email addresses, raw field values, IP addresses, and capability tokens from `audit_event` payloads
  and `signkit-completion-manifest-v1`. Linking `recipientId` to the human email/name relies on the
  instance's `recipient` table (and `recipient_signer_change_command` ledger), mail delivery logs,
  and—once `#287` and `#288` ship—external re-authentication and evidence checkpoints.

### 4. Organizational signers and authority (法人・組織の署名者と権限の証跡)

In Japanese B2B contracts, disputes frequently turn not only on whether an individual clicked sign,
but on whether that individual had **representative authority (代表権)** or **delegated authority
(代理権・決裁権限)** to bind a corporate entity.

- **What SignKit records today**:
  - The recipient's configured `name` and normalized `email` on the `recipient` row (and optional
    `signatureDisplayName`, explicitly labeled in the UI as an unverified suggestion from the
    sender).
  - Sequential or parallel `approver` steps (`recipient.approved`) that an organization can place
    before `signer` steps to record internal pre-execution approval in the same audit chain.
  - If the sender explicitly opts in (`allowSignerChange: true`, disabled by default), an unopened
    request may be handed off up to 5 times; the append-only `recipient_signer_change_command`
    table stores `updated_at`, `previous_name`, `previous_email`, `new_name`, and `new_email`
    (projected to operators on envelope detail as `signerChanges`: `{ changedAt, previousName,
previousEmail }`) and chains a `recipient.signer_changed` audit event.
- **What SignKit does NOT verify**:
  - SignKit does **not** verify corporate registration (商業登記), representative director status,
    employment, corporate email domain ownership, or internal delegation authority of either an
    initial recipient or a replacement signer after `signer-change`.
- **Recommended evidentiary practices for organizational signers**:
  1. Require corporate-domain email addresses controlled by the counterparty organization and retain
     pre-contract correspondence confirming the authorized signer's identity and title.
  2. Use SignKit's `approver` role for internal legal/management review before `signer` execution,
     and leave `allowSignerChange` disabled when the sender requires execution by a specifically
     vetted authorized representative.
  3. Retain external corporate authority evidence—such as internal approval workflows (稟議書),
     powers of attorney (委任状), authority matrices (職務権限規程), or counterparty confirmation
     letters—indexed to the SignKit `envelopeId` and `manifestSha256`.
  4. When stronger statutory or counterparty proof of corporate representative identity is
     required, wait for signer-time re-authentication (`#287`) with enterprise SSO/IdP assertions or
     signer-held corporate/representative certificates (`#289`), or use an accredited certificate
     service outside SignKit.

## Product wording and documentation review

Existing product copy across `README.md`, `docs/api.md`, `docs/cli.md`, `docs/deployment.md`,
`docs/architecture/pdf-sealing.md`, `docs/architecture/executed-agreement-pdf.md`,
`docs/operations/pdf-sealing.md`, `messages/en.json`, and `messages/ja.json` was audited against the
four configurations:

- **Consistent surfaces**: `README.md`, `docs/architecture/pdf-sealing.md`,
  `docs/operations/pdf-sealing.md`, `docs/architecture/documents-localization-open-core.md`, and
  `messages/en.json` consistently distinguish the visual executed PDF from the optional PAdES
  instance seal, avoid "certification signature" / DocMDP wording, and make no claim of advanced,
  qualified, or Article 3-presumed electronic signatures.
- **Tightened wording**: `docs/api.md` previously described completion PDFs as `"not PAdES-certified
signatures"` and `docs/architecture/executed-agreement-pdf.md` described them as `"not a certified
or sealed (PAdES) PDF"`, which risked conflating PAdES approval seals with PDF certification
  (DocMDP) signatures; both now state `"not PAdES-signed PDFs"` / `"not a PAdES-signed PDF"`.
- **Japanese UI wording note**: `messages/ja.json` titles the seal section `"インスタンス署名付きPDF"`
  (`envelope_pdf_seal_title`) while status/download labels (`envelope_pdf_seal_status_published`,
  `envelope_pdf_seal_download_action`, `envelope_pdf_seal_download_error`) use `"署名済みPDF"`.
  Future UI copy updates should keep `"インスタンス署名付きPDF"` (or `"プロバイダー署名付きPDF"` once
  provider-key signing is generalized) consistent across button and status labels so it is never
  confused with the visual completed PDF.

All user-facing UI, API descriptions, marketing copy, and customer documentation must follow this
wording matrix:

| Configuration                      | Permitted wording (EN / JA)                                                                                                                                                        | Prohibited wording (EN / JA)                                                                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Visual completion                  | "Visual executed agreement PDF with hash-chained audit evidence" / "目視用の完了済み契約PDFおよびハッシュ連鎖監査証跡"                                                             | "Cryptographically signed PDF", "PAdES-signed", "Article 2 / Article 3 compliant" / "電子署名法適合", "第3条の推定が適用される"                                                                      |
| Legacy instance seals              | "Historical instance-sealed PDF (read-only)" / "過去のインスタンス署名付きPDF (閲覧・ダウンロードのみ)"                                                                            | "Provider-key user signature", "Article 2(1) witness signature" / "立会人型電子署名"                                                                                                                 |
| Provider-key PAdES (`#284`/`#285`) | "Independently validated PAdES B-B instance/provider-key signature authorized by verified signer instructions" / "検証済み署名指示に基づく独立検証済みPAdES B-Bプロバイダー鍵署名" | "PDF certification signature", "DocMDP", "qualified electronic signature", "Article 3 presumed", "B-LT / B-LTA", "timestamped (when B-B only)" / "認定電子署名", "電子署名法第3条の推定", "長期署名" |
| Signer-held certificates           | "Not supported in this release (tracked in #289)" / "現行リリースでは未対応 (#289)"                                                                                                | Any claim or implication that recipients sign with their own X.509, JPKI, or accredited CA certificates                                                                                              |

The provider-key PAdES wording applies only to envelopes with signers. Do not use it for a sealed
[one-way issued envelope](#one-way-issued-envelopes): no signer instructed that seal.

## Evidence samples from tested configurations

The following redacted, fixture-derived JSON payloads show the exact schemas verified by SignKit's
automated test suite (`completion-manifest.spec.ts`, `signing-instruction-evidence.spec.ts`,
`src/lib/http/authorized-pdf-seal-provider.spec.ts`,
`tools/pdf-seal-authority/gateway/gateway.spec.ts`,
`tools/pdf-seal-authority/validator/test_validator.py`, and `pdf-seal-api.spec.ts`). All IDs,
digests, and timestamps below are synthetic test fixtures (except `textSha256`, which is the real
SHA-256 of the immutable version-1 Japanese signing instruction statement).

### 1. Visual completion manifest with `#284` signing instruction evidence

Exported via `GET /api/v1/envelopes/{envelopeId}/evidence` (`signkit-completion-manifest-v1`, with
fixed canonical key order matching `canonicalManifestJson()`):

```json
{
	"schema": "signkit-completion-manifest-v1",
	"envelopeId": "01910000-0000-7000-8000-000000000001",
	"title": "Master Services Agreement",
	"sentCommitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	"draftArchiveSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
	"fieldGeneration": 1,
	"completedAt": "2026-09-23T00:05:00.000Z",
	"documentSetHash": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
	"documents": [
		{
			"sha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
			"id": "01910000-0000-7000-8000-000000000010",
			"kind": "pdf",
			"position": 0,
			"title": "Agreement",
			"byteSize": 24576,
			"pageCount": 2
		}
	],
	"recipients": [
		{
			"id": "01910000-0000-7000-8000-000000000020",
			"role": "signer",
			"routingOrder": 1,
			"status": "completed",
			"decisionEventId": "01910000-0000-7000-8000-000000000030",
			"decisionAt": "2026-09-23T00:05:00.000Z"
		}
	],
	"fields": [
		{
			"id": "01910000-0000-7000-8000-000000000040",
			"fieldType": "signature",
			"valueSha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
		}
	],
	"auditProof": {
		"anchorEventType": "envelope.completed",
		"anchorEventId": "01910000-0000-7000-8000-000000000031",
		"headSequence": 5,
		"verifiedEventCount": 5,
		"hashChainVerified": true
	},
	"signingInstructions": {
		"version": 1,
		"sentEventId": "01910000-0000-7000-8000-000000000025",
		"sentEventHash": "1111111111111111111111111111111111111111111111111111111111111111",
		"sentCommitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		"sentPdfSha256": ["dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"],
		"parties": [
			{
				"recipientId": "01910000-0000-7000-8000-000000000020",
				"role": "signer",
				"routingOrder": 1,
				"decisionEventId": "01910000-0000-7000-8000-000000000030",
				"decisionEventHash": "2222222222222222222222222222222222222222222222222222222222222222",
				"signedAt": "2026-09-23T00:05:00.000Z",
				"signingInstruction": {
					"version": 1,
					"locale": "ja",
					"sentEventHash": "1111111111111111111111111111111111111111111111111111111111111111",
					"textSha256": "73e4d4f39bfd8b83bee57b083692c70d59130b0a17fa8c4fd1fc0eeeeb11e23b",
					"fieldGeneration": 1
				},
				"fields": [
					{
						"id": "01910000-0000-7000-8000-000000000040",
						"fieldType": "signature",
						"valueSha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
					}
				]
			}
		]
	}
}
```

### 2. Instruction-authorized ES256 grant claims (`#285`)

Signed by the independently managed instruction issuer (`typ: "signkit-pdf-seal-authorization+json"`,
`alg: "ES256"`, 300-second lifetime) and verified by the key gateway before admitting a single
provider-key operation:

```json
{
	"version": 1,
	"issuer": "example-seal-issuer",
	"audience": "example-instance-scope",
	"issuedAt": 1790121900,
	"expiresAt": 1790122200,
	"envelopeId": "01910000-0000-7000-8000-000000000001",
	"operationId": "01910000-0000-7000-8000-000000000050",
	"sourceSha256": "4444444444444444444444444444444444444444444444444444444444444444",
	"sourceByteSize": 49152,
	"requestedProfile": "pades-b-b",
	"signerCertificateSha256": "5555555555555555555555555555555555555555555555555555555555555555",
	"sealPolicyId": "seal-policy-v1",
	"validationPolicyId": "validation-policy-v1",
	"tsaPolicyId": null,
	"tsaTrustBundleSha256": null,
	"evidenceSha256": "6666666666666666666666666666666666666666666666666666666666666666",
	"sentEventHash": "1111111111111111111111111111111111111111111111111111111111111111"
}
```

### 3. Independent validator report and public published seal status

#### 3a. Independent validator HTTP response (`PUT /pdf-seal-validations/{validationId}`)

Returned by `tools/pdf-seal-authority/validator/server.py` (persisted as the immutable validation
report object before atomic publication; invalid documents instead return `"status": "invalid"` with
`"failureCodes"` and omit `"checks"`):

```json
{
	"validationId": "01910000-0000-7000-8000-000000000060",
	"operationId": "01910000-0000-7000-8000-000000000050",
	"sourceSha256": "4444444444444444444444444444444444444444444444444444444444444444",
	"sourceByteSize": 49152,
	"sealedSha256": "7777777777777777777777777777777777777777777777777777777777777777",
	"sealedByteSize": 56320,
	"requestedProfile": "pades-b-b",
	"achievedProfile": "pades-b-b",
	"signerCertificateSha256": "5555555555555555555555555555555555555555555555555555555555555555",
	"sealPolicyId": "seal-policy-v1",
	"validationPolicyId": "validation-policy-v1",
	"tsaPolicyId": null,
	"tsaTrustBundleSha256": null,
	"status": "valid",
	"validatorReceiptId": "pdfv1:8888888888888888888888888888888888888888888888888888888888888888",
	"checks": {
		"sourcePrefixExact": true,
		"incrementalUpdateValid": true,
		"byteRangeComplete": true,
		"cmsSignatureValid": true,
		"cmsSubFilter": "ETSI.CAdES.detached",
		"signerCertificateProtected": true,
		"signerCertificateDigestMatches": true,
		"certificatePathValid": true,
		"sealPolicyValid": true,
		"invisibleApprovalSignature": true,
		"docMdpAbsent": true,
		"noPostSealChanges": true,
		"timestamp": null
	}
}
```

#### 3b. Public published seal status (`GET /api/v1/envelopes/{envelopeId}/pdf-seal`)

Exposes only public verification digests and timestamps—never object keys, provider/validator
receipts, lease tokens, or audit hashes:

```json
{
	"pdfSeal": {
		"envelopeId": "01910000-0000-7000-8000-000000000001",
		"status": "published",
		"requestedProfile": "pades-b-b",
		"achievedProfile": "pades-b-b",
		"signerCertificateSha256": "5555555555555555555555555555555555555555555555555555555555555555",
		"sealedSha256": "7777777777777777777777777777777777777777777777777777777777777777",
		"sealedByteSize": 56320,
		"validationReportSha256": "9999999999999999999999999999999999999999999999999999999999999999",
		"validatedAt": "2026-09-23T00:06:00.000Z",
		"publishedAt": "2026-09-23T00:06:01.000Z"
	}
}
```

CI conformance runs (`tools/pades-conformance`) additionally retain EU DSS 6.5 (`PAdES_BASELINE_B`
and `PAdES_BASELINE_T`) and pyHanko validation reports plus negative tampering/policy-rejection
verification across ephemeral test certificates (`SignKit CI TEST ONLY`).

## Supported claims and open legal questions

### Supported technical claims (current release)

1. **Visual completion**: SignKit records immutable sent PDFs, frozen field geometry, versioned
   `#284` signer instructions, and a SHA-256 hash-chained audit trail, and produces deterministic
   `executed-agreement-v1` PDFs and `signkit-completion-manifest-v1` JSON/Markdown artifacts.
2. **Instruction-authorized provider-key PAdES B-B**: when deployed under the hosted/managed
   trust boundary with `aws-kms` or `pkcs11-hsm` (or `vercel-kms` for internal self-hosted use
   only), SignKit restricts provider-key signing to envelopes with independently verified `#284`
   signer instructions (and, only where the authority opts in,
   [one-way issued envelopes](#one-way-issued-envelopes)), enforces one-use-per-envelope admission
   on a standalone replay ledger, independently validates all 12 PAdES B-B structural and
   cryptographic checks offline, and re-verifies bytes on every download.
3. **Clear non-claims**: SignKit does not currently claim Article 3 presumption, automatic
   post-consent sealing (`#286`), signing-time MFA/re-authentication (`#287`), external evidence
   checkpoints (`#288`), live `pades-b-t` in the bundled gateway, B-LT/B-LTA long-term validation,
   signer-held certificates (`#289`), or verification of corporate signing authority.

### Open legal questions for counsel review

1. **Manual operator trigger under Article 2(1)**: does the current explicit operator
   `POST /pdf-seal` trigger (prior to `#286` automatic post-consent sealing) affect whether the
   provider-key signature is treated as performed solely upon the user's instruction without
   intervening third-party intent, or must `#286` ship before making any Article 2(1) claim?
2. **Certificate trust profile**: for the target Japanese customer segment and a potential Grey Zone
   Elimination System inquiry, is an operator-managed private CA sufficient, or is a certificate
   from a publicly trusted (AATL / Adobe-trusted) or Japanese accredited CA required?
3. **Timestamping and statutory retention**: how does the absence of RFC 3161 trusted timestamps in
   the bundled `pades-b-b` gateway (and the absence of B-LT/B-LTA) affect evidentiary weight and
   Electronic Bookkeeping Act (電子帳簿保存法) compliance over multi-year contract retention?
4. **Minimum authentication strength for Article 3 (`#287`)**: which specific signing-time
   re-authentication factors (for example email OTP, SMS OTP, TOTP, passkey, or federated enterprise
   IdP step-up) and identity-proofing policies are required by counsel to support an Article 3
   position once `#287` and `#288` are implemented, and how should the bearer recipient CLI surface
   (`/api/v1/recipient/**`) be restricted or gated for workflows targeting Article 3?
5. **External evidence retention (`#288`)**: what retention period, immutability controls, and
   independent third-party checkpointing are needed to substantiate provider-side process integrity
   under Article 3?
6. **Impact of `allowSignerChange`**: when a sender enables recipient-initiated signer handover
   (`allowSignerChange: true`), does the lack of sender re-confirmation or organizational authority
   verification affect Article 2(1) attribution or Article 3 uniqueness?
7. **Hosted vs. self-hosted service boundary**: what contractual terms, operator disclosures, and
   customer-responsibility matrices are required so self-hosted deployments (including `vercel-kms`
   internal deployments) are clearly distinguished from any hosted service reviewed under the Grey
   Zone Elimination System?
