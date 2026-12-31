# Development Control projector

This directory is an offline, pure DEV-504 reducer. Its returned state is the only persistence
artifact: the implementation performs no database, schema, migration, outbox, network, or host
operation.

The current public HostEvent v1 contract still permits sequence zero. Until that contract is cut
over, this reducer validates the complete envelope locally and additionally requires positive,
one-based stream sequences. Projection handlers are injected by exact `event_type`; the production
mapping from the DEV-502/DEV-503 normalized engine observations into canonical HostEvents is a later
integration dependency, not invented here.

Targeted checks run directly without changing the contested package-level wiring:

```bash
pnpm exec tsc -p plugins/dev-control/projector/tsconfig.build.json
pnpm exec tsc --noEmit -p plugins/dev-control/projector/tsconfig.json
pnpm exec vitest run --config plugins/dev-control/projector/vitest.config.ts
```
