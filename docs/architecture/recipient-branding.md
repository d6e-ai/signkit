# Recipient-page branding

Recipient pages (`/sign`, `/sign/[envelopeId]`, `/c/[token]/view`) continue to be served directly by
each self-hosted SignKit deployment so signing tokens and recipient sessions stay isolated from the
operator console's cookies and origin. When a deployment is registered with an OEM console, SignKit
resolves the display brand name and optional logo from D6E Auth instead of keeping a hardcoded list
of OEM brands in this repository.

## Server-to-server contract

SignKit queries branding only when both `SIGNKIT_CONSOLE_URL` and the server's D6E Auth client
credentials (`D6E_AUTH_BASE_URL`, `D6E_AUTH_CLIENT_ID`, `D6E_AUTH_CLIENT_SECRET`) are valid, and
only for recipient-surface page loads or logo proxy requests. Redirected operator paths never fetch
branding.

- Request: `GET {D6E_AUTH_BASE_URL}/api/v1/console/server-branding`
- Authentication: HTTP Basic with `D6E_AUTH_CLIENT_ID:D6E_AUTH_CLIENT_SECRET`
- Transport guards: `Accept: application/json`, `redirect: 'error'` (credentials never follow
  redirects), 1,500 ms timeout, and a 16 KiB response body cap.
- Privacy boundary: no recipient token, envelope identifier, cookie, or visitor header is sent to
  D6E Auth.

Expected responses:

- `200 OK` JSON object `{ "brandName": string | null, "logoUrl": string | null }` (omitted fields
  are treated as `null`).
- `204 No Content` or `404 Not Found`: standard default SignKit branding (`null`).

## Validation

SignKit never injects raw HTML, scripts, or inline SVG from the branding response.

- `brandName`: plain text with no ASCII control characters or Unicode BiDi override/isolate
  characters, trimmed to 1 to 80 characters. Invalid or blank values fall back to the default app
  name.
- `logoUrl`: either an absolute `https:` URL (or `http:` only for exact loopback hosts during local
  development), or a root-relative path starting with `/` (rejecting `//`, backslashes, and literal
  or percent-encoded `..` segments) resolved against `D6E_AUTH_BASE_URL` and verified to keep the
  same origin. Credentials, `#` fragments, control characters, and values longer than 2,048
  characters are rejected.

## Same-origin logo proxy and CSP preservation

Recipient pages stay under the strict `img-src 'self' data:` and `script-src 'self'` CSP, and
recipient browsers never request external logo hosts directly.

- The root layout maps any validated upstream `logoUrl` to the same-origin path
  `/branding/logo?v=<16-char-sha256-prefix>`.
- `GET /branding/logo` resolves the upstream logo server-to-server without sending client
  credentials and with `redirect: 'error'`, a 1,500 ms timeout, a 256 KiB byte limit, and an
  explicit image MIME allowlist (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif`,
  `image/svg+xml`).
- Responses carry `Content-Security-Policy: default-src 'none'; sandbox; frame-ancestors 'none'` and
  `X-Content-Type-Options: nosniff`.
- Rendered `<img>` tags attach their error handler after hydration (no inline `onerror` attribute in
  SSR HTML), set `referrerpolicy="no-referrer"` and `alt=""`, and hide the image on load error while
  keeping the text brand name visible.

## Caching and failure fallback

Branding or logo failures must never block or degrade recipient signing or completed-document
access.

- Fresh TTL: 5 minutes in both the bounded process-local cache (at most 8 entries, storing plain
  values only and never request-bound Promises) and, on Cloudflare Workers, `platform.caches.default`
  under SHA-256-hashed internal cache keys containing neither client secrets nor raw identifiers.
- Transient failures (timeout, network error, 5xx, oversized body, unsupported MIME type, invalid
  JSON, or structurally invalid payload): reuse cached data up to 24 hours old if present, record a
  30-second retry backoff so sustained outages do not add latency to every page load, and otherwise
  fall back to default SignKit branding (`null`).
- Authorization rejections (`401` / `403`): advance the cache generation guard (preventing an
  in-flight refresh from repopulating caches), clear both caches, and fall back to default branding
  (`null`).
- Failure logs emit only fixed event names plus HTTP status or error name, never credentials or
  configured URLs.
