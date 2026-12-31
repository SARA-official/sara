# Schema V1 cutover package

This directory is the separately reviewed, one-time adoption contract for moving an existing SARA
database to Schema V1. It is not an ordinary Flyway migration directory. The generated manifest is
the authority for execution order, role, timeout, source digest, postcondition, and operational
file identity. The active post-cutover continuation path is `database/migrations/`.

The current `sara.schema-v1-cutover-manifest.v2` has top-level digest
`2c54195d7b0c6adf1eb741abce73db3cdbd269e89c48ad255366a2834c8a9e80`; the formatted manifest file
digest is `5745138e09c48242aa685574362eb424caabe20c2a532d94a80d14d18cc62ee0`.

## Operational files

| Purpose                          | Path                                                   | SHA-256                                                            |
| -------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------ |
| Restart-state classifier         | `inspect-adoption-state.sql`                           | `13187e308ab4d2d9fc646691a3adad6d0449d7342e533dcd8d9dd1258149a897` |
| Apply preflight                  | `preflight.sql`                                        | `2b93f6c91a0db735c34dc729b95a939fec5f70f0ccce005090dbc97a85bf5875` |
| Pre/post preservation capture    | `capture-data-evidence.sql`                            | `21879b399c471712966a4a99ac1d315f6d3d8472b711f985a61b524bc3a43f99` |
| Preservation comparator          | `../../../scripts/schema-v1/compare-data-evidence.mjs` | `c5884cf86417e6d4cbc716e47f3dbe60b9356a255a2efbe048abb251c0bdc4a0` |
| Reviewed cutover delta           | `upgrade.sql`                                          | `3d39b6d430dc550dec18f170d46e55d5cc759f964c63ca4a50aefc4c81352690` |
| Verification-candidate finalizer | `finalize-verification-candidate.sql`                  | `f5f765c5483dde7f7c4fb2219aa63dde1d3b81c35e1e0787d9d0bc151a4a0139` |
| Independent data verifier        | `verify-data.sql`                                      | `8e478dea198ea7b684e362da9c2e8498c152a837b0ffaa5c67f53bca7d5cecb7` |

## Digest-pinned local sources

The manifest also consumes reviewed archive sources under `database/forward/migrations/`. The seven
direct files retained in `sources/` are the cutover-specific inputs and postconditions:

| Path                                                                       | SHA-256                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `sources/20260815000000_heartbeat_enrich_claim_failed_retry_v1.pre.sql`    | `3cc9bbe6294d137bca99de7347bde3f13723a158153ec51daeab8b9ef9a7789a` |
| `sources/20260912080000_logging_partition_tenant_rls_v1.postcondition.sql` | `67f5f6e3355fd8c39b8b69df65b7b3a39f9fe5e31c36978b47c44099f6851518` |
| `sources/20260912080000_logging_partition_tenant_rls_v1.sql`               | `14db130da3049590d0c1274d5e6b790ae33f5adbfe2d7134fd96cae34a77322f` |
| `sources/finalize-agent-session-step-backfill-v1.sql`                      | `fd97d423b30301008b5486f77971d826ac7756b582bffb7c3a7f0218bbd39089` |
| `sources/security-boards-acl-v1.sql`                                       | `91282dfe7c03093d494c33e38a0f433cde613765f877814ac038c4c24899c5fe` |
| `sources/security-runtime-boundary-v1.sql`                                 | `f99b878f823bd49ba65186532d298b7f7fec3970b1171b9e6814d3cb03c87c75` |
| `sources/validate-agent-session-run-tool-scope-v1.sql`                     | `fdb953e3ae1710117cc23f0fbeb79e4152a5a493e1c48f52f34ce6f1a80ebce7` |

## Verification

Regenerate or check the package only through the canonical generator:

```bash
node scripts/schema-v1/build-cutover-delta.mjs --check
node --test scripts/schema-v1/build-cutover-delta.test.mjs
```

Adoption additionally requires exact database identity, release-bound authorization, writer/ingress
fencing, backup and restore evidence, pre/post data preservation evidence, the independent data
verifier, and epoch registration through `scripts/db-v1/`. Never run these SQL files directly
against a shared database.
