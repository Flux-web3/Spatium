# Contributing

## Product identity and scope

**Product:** SPATIUM, an independent crypto-only market-intelligence and signal product. **Engine:** VIE (Volume Intelligence Engine). **Asset scope:** crypto Spot and linear perpetual markets only. No FX, metals, commodities, equities or other non-crypto asset classes are in scope. SPATIUM is separate from FortaFlow; any optional interoperability requires a separately approved, versioned, read-only contract.

Keep VIE as the engine/subsystem name. Do not rename package identifiers, database schema names, migration files, issue IDs or repository paths as part of the product-brand change.

## Required workflow

1. Work on a feature branch; do not develop directly on main.
2. Keep changes narrowly scoped and dependency-ordered.
3. Add deterministic tests for domain and adapter behaviour.
4. Run `npm run verify` before opening a pull request.
5. Include the tested commit SHA and relevant test evidence in the pull request.
6. Do not mark market-data, quantitative or operational work complete based only on compilation.

## Project constraints

- Crypto Spot and linear-perpetual scope only.
- No FX/metals/commodities/equities or other non-crypto market adapters.
- No live execution or private exchange trading credentials.
- All external data must retain source, unit, timestamps and provenance.
- Missing, stale, incomplete or invalid data must fail closed.
- Strategy parameters must be versioned and tested; do not introduce unapproved production defaults.

Use conventional commit messages such as feat:, fix:, test:, docs:, refactor: and chore:.
