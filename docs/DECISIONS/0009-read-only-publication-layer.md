# ADR-0009: Read-only performance publication layer

**Status:** Implemented and tested locally. **Not deployed.** The hosting, viewer-access and public-URL decision is still with the owner.
**Date:** 2026-12-01
**Issue:** [VIE-004 #6](https://github.com/Flux-web3/VIE-MAVI/issues/6)

## Context and conflict

- The cloud architecture record (§9) says "No public HTTP service in the first release". The same record and the later, owner-approved signal-performance specification require a shared read-only **VIE Bot Performance** dashboard for product users, with an unauthenticated public URL left as a separate decision.
- The newer, more specific requirement governs the dashboard. The older rule still governs everything else: the worker stays private and outbound-only, and no general-purpose HTTP API exists.

## Decision: the narrowest architecture that satisfies the requirement

1. **Separate process.** `apps/publication` is a separate entry point (same image, not the default command). The research/ingestion worker gets no inbound route.
2. **Separate data plane.**
   - The service connects as `vie_publication_reader`: `USAGE` on schema `vie_pub`, `SELECT` on four views of the current publication, `EXECUTE` on `vie_pub.viewer_token_valid()`. Nothing in schema `vie`, no writes.
   - Sanitized records are written by the operator or worker into `vie_pub`, built from field allowlists checked in code and in the database.
   - Production mode refuses synthetic and imported data and test-only policies.
3. **Precomputed only.** Requests read published snapshots. No analytics run on a page request.
4. **Fail-closed access.**
   - Viewer grants: hashed tokens with an expiry, revocable once, never listed.
   - No authenticator means every request is denied.
   - A static test-token adapter exists for local tests and is refused in production.
   - No unauthenticated mode exists.
   - No external authentication vendor was added.
5. **Read-only surface.**
   - GET/HEAD only.
   - Strict input validation, bounded pages and per-client rate limits.
   - Security headers (CSP without inline scripts, frame-ancestors none, no CORS) and generic error bodies.
   - No admin, settings, order, position or exchange endpoints.
6. **Disabled by default.** The service refuses to start unless `VIE_PUBLICATION_ENABLED=true`, and production requires `verify-full` TLS to the database. Nothing was provisioned or deployed.

## Open owner decisions (needed before enabling)

- Hosting: provider, region, TLS termination and domain.
- Viewer audience and onboarding, grant lifetime and revocation process.
- Whether an unauthenticated public URL is ever allowed (needs a separate publication and privacy review).
- Rights to redistribute any exchange-derived values shown.
- Monitoring, log retention and an incident contact for the public surface.

## Consequences

- The cloud record should be amended: "no public HTTP service" applies to the worker; the publication service is a separate, access-controlled, read-only surface. A Notion note records this.
- Deployment needs a second service plus a login role that is a member of `vie_publication_reader` (see OPERATIONS.md).
