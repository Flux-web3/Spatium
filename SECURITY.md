# SPATIUM security policy

This repository is private and SPATIUM's initial service is read-only.

**Product:** SPATIUM, an independent crypto-only market-intelligence and signal product. **Engine:** VIE (Volume Intelligence Engine). **Asset scope:** crypto Spot and linear perpetual markets only. No FX, metals, commodities, equities or other non-crypto asset classes are in scope. SPATIUM is separate from FortaFlow; any optional interoperability requires a separately approved, versioned, read-only contract.

## Scope

Security issues include exposed credentials, unauthorized SPATIUM bot access, data-isolation failures, unsafe dependency or build changes, injection vulnerabilities, and controls that could unintentionally add exchange order-writing capability.

## Reporting

Use GitHub's private Security Advisory workflow for this repository. Do not put secrets, API tokens, personal data or exploit details in public issues or commit messages.

## Non-negotiable controls

- No exchange trading keys or withdrawal permissions.
- Telegram access must be allowlisted before bot activation.
- Secrets must be injected at runtime and must never be committed.
- The service must fail closed on untrusted or invalid market data.
- Live order execution is outside this project's approved scope.
