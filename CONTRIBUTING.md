# Contributing

This is a private, single-owner project. Changes still follow explicit engineering controls.

## Required workflow

1. Work on a feature branch; do not develop directly on main.
2. Keep changes narrowly scoped and dependency-ordered.
3. Add deterministic tests for domain and adapter behaviour.
4. Run npm run verify before opening a pull request.
5. Include the tested commit SHA and relevant test evidence in the pull request.
6. Do not mark market-data, quantitative or operational work complete based only on compilation.

## Project constraints

- VIE crypto scope only until the documented VIE release gate passes.
- MAVI implementation remains deferred.
- No live execution or private exchange trading credentials.
- All external data must retain source, unit, timestamps and provenance.
- Missing, stale, incomplete or invalid data must fail closed.
- Strategy parameters must be versioned and tested; do not introduce unapproved production defaults.

Use conventional commit messages such as feat:, fix:, test:, docs:, refactor: and chore:.
