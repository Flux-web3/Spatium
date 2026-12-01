# Security policy

This repository is private and the initial service is read-only.

## Scope

Security issues include exposed credentials, unauthorized bot access, data-isolation failures, unsafe dependency or build changes, injection vulnerabilities, and controls that could unintentionally add exchange order-writing capability.

## Reporting

Use GitHub's private Security Advisory workflow for this repository. Do not put secrets, API tokens, personal data or exploit details in public issues or commit messages.

## Non-negotiable controls

- No exchange trading keys or withdrawal permissions.
- Telegram access must be allowlisted before bot activation.
- Secrets must be injected at runtime and must never be committed.
- The service must fail closed on untrusted or invalid market data.
- Live order execution is outside this project's approved scope.
