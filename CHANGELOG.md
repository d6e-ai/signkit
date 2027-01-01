# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Documents that nobody has to sign, such as certificates, receipts, and notices, can be completed without a signer: `POST /api/v1/envelopes/{envelopeId}/issue` (scope `envelopes:send`) issues a draft that has no fields and sends the completed document to up to 50 optional `cc` recipients. A signing authority refuses to seal such an envelope unless it is deployed with `SEAL_ALLOW_ONE_WAY_ISSUANCE` set to `"true"`. See [one-way issuance](docs/architecture/envelope-model.md#one-way-issuance-post-apiv1envelopesenvelopeidissue) ([#364](https://github.com/d6e-ai/signkit/pull/364)).
- `signkit envelopes issue` issues an envelope this way from the CLI. See [CLI](docs/cli.md) ([#365](https://github.com/d6e-ai/signkit/pull/365)).
- A [technical and legal review record](docs/architecture/japan-esignature-legal-assessment.md) maps each signing configuration to Articles 2 and 3 of Japan's Electronic Signatures Act and lists the open questions for counsel. It claims no legal effect ([#367](https://github.com/d6e-ai/signkit/pull/367), [#368](https://github.com/d6e-ai/signkit/pull/368)).

### Changed

- This release has migrations: `0065_dashboard_search_keys.sql` and `0065_envelope_issue.sql` on D1, `0061_dashboard_search_keys.sql` and `0061_envelope_issue.sql` on PostgreSQL. Apply them before the new version serves traffic ([#364](https://github.com/d6e-ai/signkit/pull/364), [#366](https://github.com/d6e-ai/signkit/pull/366)).
- A new scheduled job, `POST /api/v1/system/dashboard-search/backfill`, prepares existing titles and recipient names with non-ASCII characters for the search described below. Cloudflare Workers runs it with the other scheduled jobs; on other hosts, add it to your scheduler as in [deployment](docs/deployment.md) ([#366](https://github.com/d6e-ai/signkit/pull/366)).
- Do not go back to 1.3.1 while an envelope issued without a signer is still waiting for its completed document. 1.3.1 marks that document as failed, and it cannot be retried after upgrading again ([#364](https://github.com/d6e-ai/signkit/pull/364)).

### Fixed

- The envelope list search (`GET /api/v1/dashboard`) ignores upper and lower case in every script, not only ASCII, and finds a name whether its accents or voiced kana are stored composed or decomposed, with the same results on D1 and PostgreSQL. Accents still count: `elodie` does not find `Élodie`. Titles and names saved before the upgrade are found this way once the new scheduled job has processed them ([#366](https://github.com/d6e-ai/signkit/pull/366), [#368](https://github.com/d6e-ai/signkit/pull/368)).
- On Cloudflare D1, searching envelopes or contacts for a long text, such as 17 or more Japanese characters or 49 or more ASCII characters, failed with an error. Searches up to the 200-character limit now work. PostgreSQL was not affected ([#369](https://github.com/d6e-ai/signkit/pull/369)).

### Security

- create-signkit extracts release bundles with tar 8.2.3 instead of 7.5.x, which fixes the published node-tar advisories. Extraction is also stricter: it still checks every member before it writes any file, and now also refuses input that is not gzip, a decompressed stream larger than the extraction caps allow, member types that tar skips, and any member described by a PAX or GNU long-name header. The docs already excluded those headers, but tar 7 applied them to the next member without reporting them, so they were not refused. Published SignKit bundles contain none of these and extract as before. This takes effect when create-signkit is next published. See [create-signkit](docs/architecture/create-signkit.md) ([#337](https://github.com/d6e-ai/signkit/pull/337)).

## [1.3.1] - 2026-12-26

SignKit 1.3.1 (app and Rust CLI). No migration and no new setting. create-signkit stays at 1.0.0, which installs and upgrades to this release.

### Fixed

- With PostgreSQL, envelopes whose signing links have all lapsed are moved to `expired` again. The expiry drain (`POST /api/v1/system/envelopes/expiry-drain`) failed with an SQL error and answered 503 whenever an envelope was due, so none expired. Envelopes already overdue expire on the next runs after the upgrade, 25 per run; D1 servers were not affected ([#357](https://github.com/d6e-ai/signkit/pull/357)).
- "Make white background transparent" in the "Stamp" tab of the signing dialog now also clears the paper of a seal photographed on grey, yellowish, or unevenly lit paper, and is ticked for such a photo as it is for a white scan. Such a photo used to keep its paper, which covered the text beneath it in the executed PDF. White scans, transparent PNGs, and images with the option off give the same result as before, and a photo whose paper cannot be told apart from the seal is left as it is. The correction happens in the browser; the API and the stored image format are unchanged ([#358](https://github.com/d6e-ai/signkit/pull/358)).

### Security

- No change to authentication or authorization. With PostgreSQL, the unused signing links of an overdue envelope are revoked when it expires, as on D1. The server still validates every signature image. The residual risks listed for 1.0.0 still apply.

## [1.3.0] - 2026-12-25

SignKit 1.3.0 (app and Rust CLI). No migration and no new setting. create-signkit stays at 1.0.0, which installs and upgrades to this release.

### Added

- Signers can stamp a signature or initials field with a round Japanese seal (hanko) from the new "Stamp" tab of the signing dialog: either one drawn from an editable name, or an uploaded PNG, JPEG, or WebP image of up to 5 MB whose white background can be made transparent. The image is resized in the browser and stored as the same bounded signature image a drawn signature uses, so the API, the audit record, and the executed PDF are unchanged ([#353](https://github.com/d6e-ai/signkit/pull/353)).
- `GET /api/v1/envelopes/{envelopeId}/deliveries` now returns `retryable`, which says whether an email that was not delivered is tried again, and the OpenAPI document describes the whole response, including what `errorCode` means. See [operator reads](docs/architecture/envelope-model.md#operator-reads-and-fields) ([#354](https://github.com/d6e-ai/signkit/pull/354)).

### Changed

- Sending an envelope or reissuing a link now starts sending right away instead of waiting for the next scheduled run: up to five of the emails that are due, oldest first. The scheduled run still sends the rest and every retry. A server invitation that D6E Auth could not take is retried right away in the same way. Failures are logged like those of the scheduled run, so existing alerts cover them (see [maintenance monitoring](docs/operations/maintenance-monitoring.md#what-gets-logged-and-when)) ([#354](https://github.com/d6e-ai/signkit/pull/354)).
- On Cloudflare Workers, reaching the daily email limit is now recorded as `e_quota_exceeded` instead of `e_daily_limit_exceeded`. It is retried as before ([#354](https://github.com/d6e-ai/signkit/pull/354)).

### Fixed

- On Cloudflare Workers, a slow or unanswered read of the branding cache can no longer hold up recipient pages (`/s`, `/sign`, `/c`) or `/branding/logo` indefinitely. Each read now ends after 500 ms and counts as a cache miss: the server asks D6E Auth instead and, if that fails too, reuses the branding it still has in memory or shows SignKit's own name. This is a precaution; brand names, logos, and cache lifetimes are unchanged. See [recipient-page branding](docs/architecture/recipient-branding.md#caching-and-failure-fallback) ([#350](https://github.com/d6e-ai/signkit/pull/350)).
- Reissuing the link of a recipient who had already opened the request now sends them the new link. The old link stopped working as intended, but the invitation email with the replacement was never sent, on both D1 and PostgreSQL, so the recipient could not finish signing. No migration. Replacements that an earlier version refused are not sent after the upgrade: reissue the link again for those recipients. See [recipient capability reissue](docs/architecture/recipient-capability-reissue.md) ([#355](https://github.com/d6e-ai/signkit/pull/355)).

### Security

- No change to authentication or authorization. A reissued link is emailed only while its recipient can still act on it, and earlier links stay revoked. Uploaded seal images are re-encoded in the browser, and the server still validates every signature image. The residual risks listed for 1.0.0 still apply.

## [1.2.0] - 2026-12-25

SignKit 1.2.0 (app and Rust CLI). No migration and no new setting. create-signkit stays at 1.0.0, which installs and upgrades to this release.

### Added

- Recipient pages (`/sign`, `/c`) show the OEM brand name and logo that D6E Auth returns for this server (`GET /api/v1/console/server-branding`), still served by SignKit itself: the logo is proxied at `/branding/logo`, so the pages' content security policy is unchanged. Results are cached, and SignKit's own name is shown when none is set, the endpoint is missing, or D6E Auth is unavailable. No new settings or migration. See [recipient-page branding](docs/architecture/recipient-branding.md) ([#346](https://github.com/d6e-ai/signkit/pull/346)).

### Changed

- Dependency updates from dependabot for npm, the Rust CLI, and GitHub Actions ([#336](https://github.com/d6e-ai/signkit/pull/336)).

### Fixed

- On Cloudflare Workers, invitation notes to D6E Auth, their withdrawals, webhook deliveries, and the DNS-over-HTTPS check of webhook hosts are sent. They used `redirect: 'error'`, which Workers rejects before sending the request, so none of them left the server; Node servers were not affected. Redirects are still refused and never followed. Invitation notes and webhook deliveries with attempts left are retried after the upgrade, but one that already failed for good is not: create a new invitation for an invitee who received no email ([#347](https://github.com/d6e-ai/signkit/issues/347)).

### Security

- No change to authentication or authorization. The brand name and logo address are read from D6E Auth with the server's existing credentials, which are never sent with the logo request; the logo must be an allowed image type and is served from SignKit's own origin under a restrictive content security policy. The residual risks listed for 1.0.0 still apply.

## [1.1.0] - 2026-12-22

SignKit 1.1.0 (app and Rust CLI). create-signkit is unchanged: create-signkit 1.0.0 installs and upgrades to this release.

### Added

- Creating an instance invitation accepts an optional `brand`: the path segment of the d6e console it was made in, such as `console` (lowercase letters, digits, and inner hyphens, at most 40 characters). The server forwards it with the invitation note so D6E Auth can brand the invitation email; D6E Auth treats unknown values as its standard console. It is kept with the delivery so retried notes carry it, and is part of the idempotent request. Requests and notes without it are unchanged. Apply D1 migration 0064 (PostgreSQL 0060) before this version. See [authorization and instance administration](docs/architecture/authorization-and-instance-administration.md) ([#330](https://github.com/d6e-ai/signkit/pull/330)).

### Security

- No change to authentication or authorization: the invitation `brand` is checked only for its shape and is not trusted for access. The residual risks listed for 1.0.0 still apply.

## [1.0.0] - 2026-12-02

Breaking: the move to console-only operation ships as a major release, SignKit 1.0.0 (app and Rust CLI) together with create-signkit 1.0.0 ([#307](https://github.com/d6e-ai/signkit/pull/307)). Update create-signkit to 1.0 before upgrading a server; earlier create-signkit versions refuse this release without changing anything.

### Removed

- Standalone operation. SignKit is operated only from a d6e console (`SIGNKIT_CONSOLE_URL`, `SIGNKIT_CONSOLE_ORIGINS`): the server's own operator pages (dashboard, envelopes, settings, setup, signed-out), its sign-in (`/auth/*`) and operator session cookie, invitation acceptance by the emailed link (`/invitations/accept` and `POST /api/v1/instance/invitations/accept`), and SignKit's own invitation email are removed. The server renders only the recipient pages (`/s`, `/sign`, `/c`); every other page path redirects to the console, or answers 503 without one. Operators authenticate with a d6e-auth access token; automation keeps using API keys.

### Added

- A sender can let a signer be changed (`allowSignerChange` on a ready signer, `readiness.signerChange` in capabilities). Before opening the documents, that signer can hand the request to someone else from the signing page or `POST /api/v1/recipient/signer-change`: the old link stops working, the new signer is mailed their own with the same expiry, `recipient.signer_changed` is recorded, and operators see the earlier signer in `signerChanges`. Apply D1 migration 0063 (PostgreSQL 0059) before this version. See [signer change](docs/architecture/recipient-signer-change.md) ([#315](https://github.com/d6e-ai/signkit/pull/315)).
- A ready signer can carry an optional `signatureDisplayName` (1–200 characters, `readiness.signatureDisplayName` in capabilities), for when someone else, such as a legal department, receives the request but the agreement should show another name. The signing page suggests it as the typed signature, which the signer can edit and must confirm; delivery, recipient identity, contacts, and audit keep using the recipient's email and name. Apply D1 migration 0062 (PostgreSQL 0058) before this version. See [signature display name](docs/architecture/envelope-model.md#signature-display-name) ([#314](https://github.com/d6e-ai/signkit/pull/314)).

### Changed

- The PDF seal authority's engine and validator containers can be placed with an optional `SEAL_LOCATION_HINT` (a Durable Object location hint), and the release command can deploy a subset of roles with `--only`.
- Console CORS also exposes `retry-after` and `x-signkit-commit-sha`, so a d6e console can pace its retry after a void, reissue, or DOCX conversion and read which draft commit a DOCX export rendered. Allowed request headers and authorization are unchanged.
- Invitations are delivered to D6E Auth as console notes (invited email, expiry, inviter, language), which D6E Auth turns into the invitation email and the console listing. A note the create request could not deliver is retried by the invitation outbox drain, which no longer needs a mail provider.
- System capabilities report the operating console as `consoleUrl`.
- `create-signkit` refuses to deploy or upgrade without the console settings: a new server enrolls with `D6E_ENROLLMENT_TOKEN`, and a server already registered passes `--console-url` and `--console-origins`. It also refuses a console URL whose origin is not among the console origins, checked after flags, state, and enrollment defaults are combined, because the server would send operators to a console whose API calls it refuses.
- Release manifests use `schemaVersion` 2. create-signkit before 1.0 refuses them before changing anything, so it cannot activate SignKit 1.0 without the console settings: update create-signkit to 1.0 first, then upgrade. create-signkit 1.0 still installs schema 1 (SignKit 0.x) releases.
- Default `Idempotency-Key` values from the browser and the Rust CLI are opaque random strings instead of UUIDv4; caller-supplied keys, UUIDv4 included, are still accepted. New PDF seal gateway receipt IDs are UUIDv7, and HSM and Vercel diagnostic request IDs are random hex; existing receipts stay readable ([#313](https://github.com/d6e-ai/signkit/pull/313)).
- Japanese messages use half-width parentheses with a space, matching the d6e console ([#318](https://github.com/d6e-ai/signkit/pull/318)).
- Publish `create-signkit` 1.0.0.
- Dependency updates from dependabot for npm, the Rust CLI, and GitHub Actions; the release workflow now pins npm 12.2.0 ([#319](https://github.com/d6e-ai/signkit/pull/319)).

### Fixed

- The contact API accepts a verified d6e-auth operator access token, as the documentation and OpenAPI already stated, so a d6e console can list, search, create, update, and delete the member's own contacts. API keys and every other bearer value are still refused.

### Security

- Operators now authenticate only with a d6e-auth access token minted for this server's client, or with an API key: the server's own sign-in and session cookie are gone. Operator access therefore rests on D6E Auth and the members' D6E Auth accounts; whoever controls a member's account can operate the servers that member belongs to, including issuing API keys, and the console needs D6E Auth to get a token. Recipient pages and API keys do not depend on it. The residual risks listed for 0.1.18 still apply.

## [0.1.18] - 2026-11-20

### Added

- d6e consoles can operate a SignKit server: operator `/api/v1/**` accepts a d6e-auth access token minted for this server's client as a Bearer (the same identity as the session cookie, never mixed with it), `SIGNKIT_CONSOLE_ORIGINS` allows listed console origins to call the operator API cross-origin, `system/capabilities` reports `version` and `publicOrigin`, and unknown API paths answer a JSON 404 ([#297](https://github.com/d6e-ai/signkit/pull/297)).
- `create-signkit` console enrollment: with `D6E_ENROLLMENT_TOKEN` in the environment, the initial deploy registers the server with D6E Auth and uses the returned OAuth client instead of an OAuth stdin file; `--console-origins`, `--console-url`, and `--server-name` set the console variables ([#297](https://github.com/d6e-ai/signkit/pull/297)).
- Automatic signing dates with explicit time zones ([#281](https://github.com/d6e-ai/signkit/pull/281)).
- Managed PDF seal services: an isolated seal authority with selectable key backends (including KMS and Vercel-managed keys), deployed together with the signing services; provider-key sealing requires independently verified signing instructions bound to the sent document version ([#291](https://github.com/d6e-ai/signkit/pull/291)–[#295](https://github.com/d6e-ai/signkit/pull/295)).
- Join without the emailed link: a signed-in user whose verified email matches a pending invitation sees it on the settings page and can accept it there. New session APIs list received invitations and accept one by id with the same transaction and checks as the link; the link keeps working.
- Invitation copy says people without an account can be invited and join after signing up with that address. Invitation mail adds a token-free way to join and links to `SIGNKIT_CONSOLE_URL` when configured.
- Maintainer-signed releases without GitHub Actions: `scripts/release-local.mjs` builds, signs, and publishes a release from one Linux x86_64 machine with the release workflow's gates, asset names, checksums, draft-first GitHub Release, and npm-before-public order. The maintainer's Sigstore bundle is published as the release asset `signkit-provenance-<tag>.sigstore.json` ([release checklist](docs/release-checklist.md)).

### Changed

- Contract navigation uses the searchable worklist throughout; sender envelopes are organized around preparation, tracking and completed documents; recipient review focuses on documents and required-field progress; settings and contacts are list-first and show authorized member profiles and invitation recipients ([#262](https://github.com/d6e-ai/signkit/pull/262)–[#267](https://github.com/d6e-ai/signkit/pull/267)).
- Automatic CI and CodeQL runs are stopped; checks run on demand ([#249](https://github.com/d6e-ai/signkit/pull/249)).
- Publish `create-signkit` 0.1.10, which accepts maintainer-signed release provenance next to the release workflow's attestations. The `provenance` result gains `kind` (`workflow` or `maintainer`).

### Fixed

- Page redirects respect the saved and browser language ([#271](https://github.com/d6e-ai/signkit/pull/271)).
- Settings secrets stay readable and dismissed creation forms reset ([#269](https://github.com/d6e-ai/signkit/pull/269)).
- Invitation acceptance: simpler acceptance and member identity feedback, readable cards in the public layout, account recovery with only actionable invitations shown, preserved form origins and hash handoffs, and account switching under the existing CSP ([#273](https://github.com/d6e-ai/signkit/pull/273)–[#279](https://github.com/d6e-ai/signkit/pull/279)).

### Security

- A d6e-auth Bearer is accepted only on the operator API, only with this server's client as audience, and never falls back to the cookie when it fails; recipient and signing routes ignore it. A console token can do what the signed-in session can, including issuing API keys, so its short lifetime and fixed audience bound the exposure ([#297](https://github.com/d6e-ai/signkit/pull/297)).
- With `SIGNKIT_CONSOLE_URL` set, creating an invitation sends D6E Auth a note with the invited email, expiry, and inviter (as this server's OAuth client) so the console can list the server for the invitee; revoking withdraws it. Notes are best effort and log no email.
- Invitations now store a recipient lookup: an HMAC of the normalized invited email under a key derived from `DELIVERY_ENCRYPTION_KEY`, deleted on acceptance, revocation, or expiry. The email itself is still never stored.
- `create-signkit` 0.1.10 also accepts a release whose Cloudflare bundle is signed by a Sigstore public-good keyless signature from a GitHub account sign-in, when the account email is pinned in `packages/create-signkit/src/release/maintainer-signers.ts` and the signed statement names the bundle digest, repository, tag, and commit. GitHub's attestations API stores only GitHub Actions-issued signatures, so the bundle is the release asset `signkit-provenance-<tag>.sigstore.json`; its location grants no trust, and a release with both that asset and workflow attestations is refused. For such a release, trust rests on that GitHub account (its sign-in and verified email) and the maintainer's build machine instead of GitHub-hosted runners running the reviewed workflow: whoever controls a pinned account can sign a release, and no third party rebuilds it. Removing a signer protects only create-signkit versions published afterwards. With no pinned signer, every maintainer signature is rejected. create-signkit 0.1.9 and earlier accept only workflow provenance and refuse maintainer-signed releases. The signer's email is public in the Sigstore transparency log and the signature asset, but create-signkit does not print it. Workflow-attested releases verify unchanged. See [create-signkit](docs/architecture/create-signkit.md#release-provenance).

## [0.1.17] - 2026-10-12

### Added

- A server-rendered contract worklist with title/recipient search, status views, bounded pages, and whole-instance counts. Action-required badges and icon-only actions with localized tooltips work on desktop and mobile ([#233](https://github.com/d6e-ai/signkit/issues/233), [#237](https://github.com/d6e-ai/signkit/pull/237)).
- Advertise the worklist read endpoint as session-only in system capabilities; it is not added to the API-key surface.

### Changed

- Simplify sender authoring/review wording and workspace-management navigation while keeping the shared Luma layout ([#229](https://github.com/d6e-ai/signkit/pull/229)).
- Reuse request-local authorization work and bound D1 list/summary reads with additive D1 and PostgreSQL indexes ([#235](https://github.com/d6e-ai/signkit/pull/235)).

### Fixed

- Load independent completion, seal, and delivery details in parallel without blocking the contract page. Clear previous completion state and supersede older seal-status reads after a seal request ([#237](https://github.com/d6e-ai/signkit/pull/237)).
- Retain completion verification compatibility for historical sends without a recorded ready-event identifier ([#229](https://github.com/d6e-ai/signkit/pull/229)).

### Security

- Worklist action flags are informational and never grant signing authority. No shared authorization cache is introduced. Known deployment risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md); Vercel remains CI-only. Portable cross-case Unicode search remains tracked separately in [#236](https://github.com/d6e-ai/signkit/issues/236).

## [0.1.16] - 2026-10-11

### Fixed

- Publish `create-signkit` 0.1.9 with authoritative active-deployment confirmation after Cloudflare version activation. Successful upgrades no longer depend on the create response echoing traffic details; the exact requested version, deployment identity, and 100% traffic are checked before reconciling triggers and recording success.

## [0.1.15] - 2026-10-11

### Added

- Let operators explicitly replace expired completion-access links and requeue exhausted completion emails, with audited, idempotent recovery and actionable delivery-failure details ([#218](https://github.com/d6e-ai/signkit/issues/218)). Existing contracts are never automatically resent.

### Changed

- Publish `create-signkit` 0.1.8 with the pinned official cf CLI for Cloudflare account/resource discovery, D1 migrations, secret-name inspection, and version activation. Worker uploads, trigger reconciliation, and D1 exports retain the verified Wrangler compatibility path.
- Complete the four-part minimal refactoring: shared ready/sign/approve operation contracts, neutral runtime dependencies, bounded-stream/backoff primitives, and browser/Rust CLI HTTP problem handling ([#223](https://github.com/d6e-ai/signkit/pull/223), [#224](https://github.com/d6e-ai/signkit/pull/224), [#225](https://github.com/d6e-ai/signkit/pull/225), [#226](https://github.com/d6e-ai/signkit/pull/226)). Authorization, database publication, public API, audit hashes, and document formats remain unchanged.

### Fixed

- Recover interrupted completion-PDF publication, reject document sets beyond completion limits before sending, report maintenance failures, and distinguish status refresh from explicit recovery ([#217](https://github.com/d6e-ai/signkit/pull/217)).
- Protect in-flight signature assets from orphan collection and bound D1 sweep statements so collection continues to advance ([#219](https://github.com/d6e-ai/signkit/issues/219)).

### Security

- Known residual risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements. The optional PAdES B-B/B-T instance seal is not a recipient certificate signature or a claim of advanced or qualified status; Vercel remains CI-only. The refactoring verification does not establish full Workers product E2E or large-PDF Worker resource limits.

## [0.1.14] - 2026-09-26

### Added

- Let senders replace an individual recipient's invitation from the Recipients tab without voiding the envelope or changing its documents ([#200](https://github.com/d6e-ai/signkit/issues/200)). Confirmation explains that the old link is invalidated and the replacement email awaits delivery. Ambiguous retries retain their idempotency key, and a failed status refresh does not misreport a successful replacement as failed.

### Fixed

- Render invitation delivery history safely when a recipient has multiple invitation deliveries, preventing duplicate-key failures after replacement while preserving the full history ([#201](https://github.com/d6e-ai/signkit/issues/201)).

## [0.1.13] - 2026-09-26

### Fixed

- Include the verified, immutable completed PDF in recipient completion emails through SMTP, Cloudflare Workers email bindings, and Cloudflare REST ([#198](https://github.com/d6e-ai/signkit/issues/198)). Publication and temporary storage failures retry instead of silently sending without the PDF; integrity failures prevent sending. PDFs above the conservative attachment budget use an explicit localized secure-download fallback.

## [0.1.12] - 2026-09-26

### Changed

- Make `create-signkit` post-deploy, upgrade, and plan bootstrap guidance explicitly conditional on a fresh or uninitialized instance, clarifying that initialized instances retain their existing owner and do not bootstrap again ([#191](https://github.com/d6e-ai/signkit/issues/191)). Only bootstrapper operator guidance is changed; instance initialization, authorization, and fail-closed safety remain unchanged.

### Fixed

- Keep a signed or approved recipient on their confirmation after completing the action in the browser. The response now exchanges the just-used capability for the bounded, evidence-checked read-only receipt before retiring the live signing cookie, so an immediate reload no longer falls through to the generic invalid page and no longer requires returning to the invitation email ([#194](https://github.com/d6e-ai/signkit/issues/194)). Unproven, mismatched, or expired evidence grants no receipt, the live capability is never retained as a substitute, and the browserless bearer API stays cookie-independent.
- Make shared recipient access, invalid/unavailable status, generic document review, and non-signer decline and approval failure wording role-neutral across English and Japanese locales, keeping signing-specific copy strictly on genuine signer controls ([#193](https://github.com/d6e-ai/signkit/issues/193)).
- Prevent application header overflow on mobile viewports by making appearance and language controls non-shrinking and breadcrumbs flexible with accessible truncation, preserving the shared 64px header height and control usability at 390px and 320px ([#195](https://github.com/d6e-ai/signkit/issues/195)).

### Security

- Known residual risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements. The optional PAdES B-B/B-T instance seal is not a recipient certificate signature or a claim of advanced or qualified status; Vercel remains CI-only.

## [0.1.11] - 2026-09-26

### Fixed

- The Documents tab for a completed envelope now prioritizes the final PDF when available, clearly labels original documents, and offers same-origin downloads.
- Make sender tabs lifecycle-aware: keep post-send field placements read-only and show delivery progress separately from each recipient signing status.
- Restore a signed/approved confirmation as a bounded, evidence-checked, read-only receipt available for 30 days; no mutation or document/artifact access authority is restored.
- Fix completion-evidence line wrapping and pagination so long identifiers and digests remain fully visible without truncation, while published artifacts remain immutable.
- Correct the D1 approval-command SQL bindings so approvals persist and route and complete envelopes correctly ([#185](https://github.com/d6e-ai/signkit/issues/185)).
- Correctly encode supported accented Latin-1 text in evidence PDFs so glyphs stay within wrapped bounds ([#188](https://github.com/d6e-ai/signkit/issues/188)).

### Security

- Known residual risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements. The optional PAdES B-B/B-T instance seal is not a recipient certificate signature or a claim of advanced or qualified status; Vercel remains CI-only.

## [0.1.10] - 2026-09-25

### Added

- Browserless recipient review, signing, approval, and decline in the Rust CLI using a recipient's own invitation capability. A separate bearer-only API serves recipient context, pinned documents/PDF, and decisions without requiring a browser session ([#177](https://github.com/d6e-ai/signkit/issues/177)).
- A real-backend CLI end-to-end test covers sender preparation, signer and approver decisions, completion evidence/PDF, and credential-leak checks against PostgreSQL and S3-compatible storage.

### Security

- Recipient capabilities remain separate from sender API keys; CLI decisions require explicit consent, and server-side role, routing, revocation, expiry, field, and idempotency checks remain in force. An automation agent must not sign on a person's behalf without that person's contemporaneous authorization for the specific document and field values.
- Known residual risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements. The optional PAdES B-B/B-T instance seal is not a recipient certificate signature or a claim of advanced or qualified status; Vercel remains CI-only.

## [0.1.9] - 2026-09-24

### Fixed

- Restore recipient viewing and signing on Cloudflare D1 by correcting the viewed-command, signed-command, and field-value writes. Migration-backed tests now cover publication, completion, routing, audit chaining, and safe replay ([#170](https://github.com/d6e-ai/signkit/issues/170)).
- Display the pinned PDF documents of sent and completed envelopes in the Documents tab, including PDF-only and mixed document sets, with localized loading failures ([#171](https://github.com/d6e-ai/signkit/issues/171)).
- Render PDF page content on first load and after navigation or resize, including Japanese CID/CMap text, with a document-open fallback when rendering fails ([#172](https://github.com/d6e-ai/signkit/issues/172)).

### Security

- Sent-document previews continue to use sender authorization, immutable revision verification, and no-store responses. Known residual risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements and the absence of PAdES/TSA certification; Vercel remains CI-only.

## [0.1.8] - 2026-09-24

### Fixed

- Advertise all three read-only revision history and diff endpoints in system capabilities, including the API-key `envelopes:read` endpoint list, so agents can discover the v0.1.7 contract-review API.

### Security

- Existing read-scope authorization and Git archive verification remain unchanged. Known residual risks are documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements and the absence of PAdES/TSA certification; Vercel remains CI-only.

## [0.1.7] - 2026-09-24

### Added

- Rust CLI mutation commands validate envelope, field, and recipient payloads offline against schemas shared with the server before sending them, and expose those schemas plus a generated OpenAPI document for agent tooling ([#161](https://github.com/d6e-ai/signkit/issues/161)).
- Verified contract revision history and diff: agents can list an envelope's Git-tracked draft revisions and fetch a Git-verified diff between any two revisions through both the HTTP API and the Rust CLI, supporting a non-mutating review-and-propose workflow ([#162](https://github.com/d6e-ai/signkit/issues/162)).

### Fixed

- Resolved a D1 envelope readiness `INSERT` arity bug in `D1EnvelopeReadyStore` where an extraneous value placeholder and `NULL` literal made the `VALUES` clause disagree with the destination columns and bound parameters, breaking the draft-to-ready transition on Cloudflare; added integration coverage against the real D1 migration chain ([#160](https://github.com/d6e-ai/signkit/issues/160)).
- Aligned the Rust CLI process exit codes with the documented `0`–`12` automation contract ([#163](https://github.com/d6e-ai/signkit/issues/163)): HTTP 429 now exits `8` (rate limited), HTTP 5xx exits `9` (server unavailable), transport failures exit `10`, timeouts exit `11`, and refused redirects exit `12`. RFC 9457 JSON on stderr still carries the original HTTP `status`. Scripts written against v0.1.x must refresh any handling of the former compact `8` code.

### Security

- Revision diffs re-verify each revision against Git history before returning content and classify tampered or unreconstructable revisions as integrity errors rather than serving unverified data.
- Known residual risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements and the absence of PAdES/TSA certification; Vercel remains CI-only and is not supported for production deployment.

## [0.1.6] - 2026-09-23

### Changed

- Cloudflare upgrades and non-initial deploys now activate the verified Worker version and then reconcile routes, custom domains, and Cron Triggers from the same release configuration before smoke verification.
- The first Worker upload—including an adopted Worker with zero published versions—continues to use complete `wrangler deploy`, as required by Cloudflare, while later deployments use the explicit version-and-trigger sequence.
- Custom-domain configuration now explicitly disables `workers.dev`, records one `custom_domain` route, and limits production smoke checks to the intended custom-domain origin instead of falling back to `workers.dev`.

### Fixed

- Follow-up to [#125](https://github.com/d6e-ai/signkit/issues/125): `create-signkit` no longer activates new Worker code without applying the release's changed routes and Cron Triggers.
- Trigger-reconciliation and first-upload failures now preserve honest non-secret partial state, including the observed or active Worker version, previous version when known, release metadata, applied migrations, D1 backup, and a retry marker; retained recovery material remains available for a safe retry.
- Smoke failure after a completed Worker-and-trigger transition keeps that coherent state instead of attempting a Worker-only rollback that could leave routes or Cron Triggers mismatched.

### Security

- Cloudflare deployment failures fail the CLI command, record observed partial state, and require explicit reconciliation when code, route, or trigger state cannot be proven complete. Known residual risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements and the absence of PAdES/TSA certification.
- A provider failure after the first `wrangler deploy` may leave remote activation or trigger state indeterminate: `create-signkit` re-inspects versions and records a retry marker when it observes a new version, but operators must still inspect and retry because Cloudflare does not expose an atomic result across all affected surfaces.

## [0.1.5] - 2026-09-22

### Added

- Verified completion-artifact downloads for senders and localized recipient receipt pages for completed PDF and evidence exports.
- Precise keyboard-only signing-field placement with bounded percentage controls, fine and coarse movement or resizing, live announcements, and exact persisted-coordinate review.

### Changed

- Recipient name and email validation now blocks readiness before network mutation and focuses the first invalid field for keyboard submissions.
- Envelope navigation keeps stable breadcrumbs during client transitions, and the product favicon is served consistently.
- Published signing fields fail closed as read-only in the sender editor until a complete field set can be reconstructed safely for whole-set replacement.

### Fixed

- Cloudflare orphan sweeps now use D1-safe bounded queries, actionable single-boundary failure logging, covered empty, retained, deletion, and provider-failure paths, and an isolated five-minute cron separate from the one-minute maintenance trigger.
- Completion download responses verify object keys, size bounds, and SHA-256 digests before returning bytes.

### Security

- Completion artifacts no longer trust object-store bytes or metadata without re-deriving the expected key and verifying the stored digest.
- Known residual risks remain documented in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md), including jurisdiction-dependent e-signature requirements and the absence of PAdES/TSA certification.

## [0.1.4] - 2026-09-17

### Added

- Durable, locale-aware instance invitation email delivery with encrypted D1 and PostgreSQL outboxes, bounded retries, crash-safe leases, and automatic Cloudflare scheduled draining.
- Explicit `cloudflare` or `smtp` mail-provider selection in `create-signkit`, including secret-safe SMTP credential provisioning.

### Changed

- Cloudflare Workers, Node/Docker, and Vercel can each use either Cloudflare Email or SMTP instead of coupling mail transport to the deployment runtime.
- Instance administration stores only stable d6e-auth subject identifiers; live name and email resolution remains the identity provider's responsibility.

### Security

- Invitation bearer tokens are no longer exposed to the administrator UI and are scrubbed from terminal delivery records.
- SMTP passwords are accepted only through bounded secret input and are never stored in deployment state or command-line arguments.

## [0.1.3] - 2026-09-17

### Added

- Durable DOCX import and export jobs with bounded retries, idempotent result publication, audit events, and equivalent D1 and PostgreSQL implementations.
- Verified GitHub build provenance for `create-signkit` release selection before any Cloudflare resource or local recovery-state mutation.
- A personal recipient contact book with private per-user ownership, conflict-safe updates, locale-aware search, pagination, and authoring-form integration.
- Rust CLI commands for uploading bounded PDF documents and atomically replacing an envelope's retained document order.

### Changed

- Completed the agent-facing API-key surface around the three live scopes: `envelopes:read`, `drafts:write`, and `envelopes:send`.
- Centralized application page width in the shared layout and removed page-local maximum-width constraints.
- Upgraded the Node container profile to Node.js 26 and added an actual Docker image build to CI.
- Refreshed pinned GitHub Actions, npm tooling, Rust randomness support, and Node.js types.

### Security

- Cloudflare release installation now fails closed when GitHub provenance is missing, invalid, ambiguous, unavailable, malformed, or does not match the downloaded bundle digest.
- API keys remain owner-bound and become unusable when their local SignKit instance owner is suspended or removed.

## [0.1.0] - 2026-09-16

First tagged release. Summary of major capabilities as implemented today:

### Added

- Envelope drafting and sending workflow: Markdown drafts tracked in a per-envelope Git repository, DOCX import/export, recipient graphs (signer/approver/viewer/cc/prefill) with routing order, signing-field placement with normalized page geometry, send/void/reissue commands, and one-shot recipient signing, approval, and decline.
- Two persistence adapters behind the same ports: Cloudflare D1 (Workers profile) and PostgreSQL 18 (Node/Docker and Vercel profiles), with dialect-specific migrations kept in parity by shared test suites.
- Object storage over R2 (Cloudflare binding) or any S3-compatible service (Node/Docker, Vercel).
- Webhook delivery: instance-owner/admin-managed endpoints, HMAC-SHA256 signed payloads, subscribed audit-event catalog, delivery history, and a drain with fail-closed SSRF protections (public-address checks, DNS rebinding mitigation).
- Completion artifacts: a canonical completion manifest re-derived from Git and SQL evidence, published once per envelope, with JSON, Markdown, and rendered PDF access for operators, API keys, and a read-only public access-grant token.
- API key (Bearer) authentication for agents: keys bound to an active local owner, explicit scopes (`envelopes:read`, `drafts:write`, `envelopes:send`), rate limiting, and exclusion from all instance/API-key/webhook management surfaces.
- Instance bootstrap and membership: fail-closed owner claim requiring `SIGNKIT_BOOTSTRAP_OWNER_EMAIL` (or the local-development-only unsafe opt-in), owner/admin/member roles, zero-PII instance invitations, and member role/status administration.
- First-party Rust CLI (`cli/`, binary `signkit`) for system capabilities, envelope inspection, completion evidence/PDF download, and API-key-authenticated authoring/send mutations.
- Independently versioned `create-signkit` npm package for deploying and upgrading the Cloudflare Workers profile from a GitHub Release, including schema-epoch refusal for incompatible populated D1 databases.
- Background job endpoints (delivery drains, reseal sweeps, envelope expiry, webhook drain, object-store orphan sweep), driven by Cloudflare's own cron trigger or an external scheduler on Node/Docker and Vercel.

### Changed

- One deployment and database now form one SignKit instance. d6e-auth supplies identity only; local active membership supplies operator authority. This intentionally replaces the unreleased organization-scoped schema.

### Security

- Recipient capabilities, completion access grants, and API keys are distinct, purpose-separated authorities that never substitute for one another.
- Delivery and session material is sealed at rest with an active/previous encryption keyring supporting rotation.
- Webhook signing secrets are sealed at rest; drain resolves hostnames with fail-closed public-address checks; destination allowlist wildcards require at least three labels.
- Uploaded PDFs reject external `/URI` actions recursively (internal `/GoTo` only).
- Known residual risks (deployment isolation, webhook SSRF edge cases, jurisdiction-dependent e-signature requirements) are tracked in [docs/architecture/deployment-and-risks.md](docs/architecture/deployment-and-risks.md).
