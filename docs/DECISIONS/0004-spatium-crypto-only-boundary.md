# ADR-0004: SPATIUM crypto-only product boundary

**Status:** Accepted  
**Decision date:** 2026-12-01  
**Decision owner:** Product owner

## Context

Earlier SPATIUM planning documents described a future multi-asset expansion. The owner has now explicitly removed that direction. SPATIUM must remain a focused crypto product and must not duplicate FortaFlow's separately governed FX/metals capabilities.

## Decision

1. SPATIUM is strictly a crypto market-intelligence and signal product.
2. Its asset scope is limited to crypto Spot and linear perpetual markets.
3. FX, metals, commodities, equities, indices, broker CFDs, prediction markets and all other non-crypto asset classes are out of scope.
4. The former SPATIUM MAVI (Multi-Asset Volume Intelligence) expansion is removed. There is no MAVI subsystem, implementation phase, release gate or future activation path in SPATIUM.
5. VIE remains the Volume Intelligence Engine powering SPATIUM. It may expand to additional crypto venues, instruments, source-qualified data types and validated crypto signal capabilities only.
6. Every new venue, instrument and data type still requires source-specific rights, exact unit/contract semantics, quality controls, quantitative validation and operational acceptance.
7. This decision does not change FortaFlow's separate roadmap, including any of its existing FX/metals capabilities. FortaFlow documentation and modules remain in their own product boundary.
8. SPATIUM remains read-only under the current approved execution boundary. This ADR does not authorise orders, account management, custody or withdrawals.

## Consequences

- Remove the former multi-asset expansion from the SPATIUM product roadmap, backlog, specifications, architecture and release sequence.
- Do not create FX/metals/MT5 adapters, schemas, providers, tasks or tests for SPATIUM.
- Keep the codebase's existing repository path, package names, schema identifiers and historical issue IDs unchanged unless separately approved as an engineering migration.
- Additional asset coverage must mean additional crypto coverage only.
- Update the README, canonical specification, supporting engineering documentation and growth strategy to reflect this decision.
- Preserve the former scope only as a superseded historical decision where audit history requires it; do not present it as a current option.
