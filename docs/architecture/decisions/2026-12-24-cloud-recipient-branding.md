# Cloud-sourced OEM branding for recipient pages

Date: 2026-12-24
Status: accepted

## Context

OEM partners operate branded consoles on top of self-hosted BYOC SignKit deployments. Recipient
pages (`/sign`, `/sign/[envelopeId]`, `/c/[token]/view`) are served by each SignKit deployment, so
OEM logos and service names need to appear there consistently even as deployments upgrade on
different schedules.

## Decision

Keep recipient-page delivery on the self-hosted SignKit deployment, keep OEM branding as cloud
source of truth in D6E Auth, and have SignKit fetch `{ brandName, logoUrl }` server-to-server from
`GET /api/v1/console/server-branding` with caching and default fallback. See
[recipient-branding.md](../recipient-branding.md) for the canonical contract.

## Rejected alternatives

- **Move recipient signing pages onto the console origin**: rejected because co-hosting untrusted
  external recipient views with operator console cookies weakens the origin and responsibility
  isolation boundary.
- **Hardcode OEM brand identifiers or assets inside SignKit deployments**: rejected because
  partner-specific code in open-source SignKit couples brand changes to every self-hosted
  deployment's upgrade cycle and splits OEM ownership away from the cloud console.

## Consequences

- SignKit remains brand-agnostic and requires no new deployment environment variables for existing
  enrolled servers.
- Cloud outages or missing endpoints cannot break signing: cached branding covers temporary outages
  up to 24 hours, and uncached failures fall back cleanly to the default SignKit brand.
- OEM branding changes apply across BYOC deployments without redeploying Workers: within the
  5-minute fresh cache TTL while D6E Auth is reachable. An image replaced at the same `logoUrl` can
  take longer, because browsers and the adapter's response cache keep it for up to 5 more minutes
  each.
