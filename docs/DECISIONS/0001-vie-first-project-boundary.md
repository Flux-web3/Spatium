# ADR-0001: VIE first; MAVI deferred

**Status:** Accepted project boundary  
**Date:** 2026-12-01

## Context

The overall project contains VIE and MAVI concepts, but the owner explicitly directed that crypto VIE be built, validated and confirmed working and active before MAVI is added.

## Decision

- Build VIE first, scoped to crypto Spot and linear perpetual markets.
- MAVI is deferred and must not be implemented in parallel.
- No exchange order-writing, position management or withdrawal capability is permitted.
- The independent service must not depend on FortaFlow.
- Future FortaFlow integration may reuse proven modules through stable, documented contracts.

## Consequences

- The first release and repository milestones are VIE-only.
- MAVI may remain documented as deferred reference scope.
- The VIE active-confirmation gate is a hard prerequisite for MAVI.
- A new decision record is required to change this boundary.
