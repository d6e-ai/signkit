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
- Transport guards: `Accept: application/json`, `redirect: 'manual'`, 1,500 ms timeout, and a 16 KiB
  response body cap. Any 3xx is a transient failure: SignKit never sends the credentials, or any
  request, to the redirect target. (`redirect: 'error'` is not used because Cloudflare Workers
  rejects it before sending the request at SignKit's compatibility date.)
- Privacy boundary: no recipient token, envelope identifier, cookie, or visitor header is sent to
  D6E Auth.

Expected responses:

- `200 OK` JSON object `{ "brandName": string | null, "logoUrl": string | null }` (omitted fields
  are treated as `null`).
- `204 No Content` or `404 Not Found`: standard default SignKit branding (`null`).

## Validation

SignKit never injects raw HTML, scripts, or inline SVG from the branding response.

- `brandName`: plain text trimmed to 1 to 80 characters. Values with control characters (`Cc`),
  invisible format characters (`Cf`: zero-width, BiDi, soft hyphen, and joiners, including those in
  emoji sequences), or U+2028 / U+2029 are rejected. Invalid or blank values fall back to the default
  app name.
- `logoUrl`: one of the following. Credentials, `#` fragments, the characters rejected in
  `brandName`, and values longer than 2,048 characters are rejected; an invalid logo is dropped and
  the brand name is kept.
  - A URL on the `D6E_AUTH_BASE_URL` origin itself, absolute or as a root-relative path starting with
    `/` (rejecting `//`, backslashes, and literal or percent-encoded `..` segments).
  - An absolute `https:` URL on a public DNS name and the default port, under the same host policy as
    webhook targets (`src/lib/security/webhook-url.ts`): IP literals, `localhost`, `*.localhost`,
    `*.local`, `*.internal`, and single-label names are rejected. The check covers the URL only; the
    name is not resolved to see whether its address is private.
  - An `http:` URL for an exact loopback host, only when `D6E_AUTH_BASE_URL` is itself a loopback
    host (local development).

## Same-origin logo proxy and CSP preservation

Recipient pages stay under the strict `img-src 'self' data:` and `script-src 'self'` CSP, and
recipient browsers never request external logo hosts directly.

- The root layout maps any validated upstream `logoUrl` to the same-origin path
  `/branding/logo?v=<16-char-sha256-prefix>`.
- `GET /branding/logo` resolves the upstream logo server-to-server without sending client
  credentials and with `redirect: 'manual'` (a 3xx is a failure, as above), a 1,500 ms timeout, a
  256 KiB byte limit, and an explicit image MIME allowlist (`image/png`, `image/jpeg`, `image/webp`,
  `image/gif`, `image/avif`, `image/svg+xml`).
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
- Edge cache reads: 500 ms for the lookup and the body together, because the Cache API has no timeout
  of its own. An overdue read counts as a miss, so the request goes on to D6E Auth or the logo URL
  and, if that fails as well, to the fallback below; what the read still delivers is discarded.
  Together with the 1,500 ms upstream timeout, branding holds up a page for at most 2 seconds and
  the logo route for at most 4. Edge cache writes run in `waitUntil` and never hold up a response.
  The limit covers SignKit's own reads, not the SvelteKit Cloudflare adapter's response cache, which
  looks up each request before SignKit runs.
- Transient failures (timeout, network error, 3xx, 5xx, oversized body, unsupported MIME type,
  invalid JSON, or structurally invalid payload): reuse cached data up to 24 hours old if present,
  record a 30-second retry backoff so sustained outages do not add latency to every page load, and
  otherwise fall back to default SignKit branding (`null`).
- Authorization rejections (`401` / `403`): advance the cache generation guard (preventing an
  in-flight refresh from repopulating caches), clear this process's memory and this data center's
  edge copy, and fall back to default branding (`null`). The default is kept in process memory with
  the same 30-second retry backoff, so a rejected client sends one request per backoff rather than
  one per page view. Other processes notice at their own next refresh.
- Concurrent requests in one process: the answer to the request that started last wins. A slower,
  earlier request that then fails or returns an older answer does not replace it, so it cannot bring
  back a removed logo.
- Removed logos (`404` / `410` from the logo URL): recorded as "no logo" in both caches, overwriting
  the edge copy of the image, so a later outage cannot bring the old logo back. The Workers cache is
  local to each data center: one that has not seen the removal, or cannot read it in time, can still
  reuse its copy during an outage, for up to 24 hours after caching it. To withdraw or replace a
  logo everywhere, change or clear `logoUrl` instead of only deleting the file.
- Served logos are `Cache-Control: public, max-age=300`, so browsers and the SvelteKit Cloudflare
  adapter's own response cache can keep showing an image for up to 5 more minutes each. When `v` does
  not name the logo being served (just after a logo change, while another process still has the
  previous one), the response is `no-store`, so the old image is not kept under the new path.
- Failure logs emit only fixed event names plus HTTP status or error name, never credentials or
  configured URLs.
