# Schema V1 baseline

This directory is the immutable, data-free baseline for SARA's active database
authority. It represents the independently verified state after the Schema V1
cutover. Historical migration ledgers may still exist as empty archive
structures in the exported catalog, but historical migration runners do not
own or modify this baseline.

Use the governed commands from the repository root:

- `pnpm db:fresh` installs this package only on a proven disposable database.
- `pnpm db:adopt-v1` upgrades and independently verifies a restored existing
  database before registering it as Schema V1.
- `pnpm db:migrate` applies later immutable Flyway migrations from
  `database/migrations/`.
- `pnpm db:verify` verifies an already registered database.

Do not replay historical `database/forward/` migrations to build a fresh
database. Do not apply these payloads directly to a shared database.

## Package contract

`manifest.json` binds exactly four payloads in this order:

1. `platform-and-roles.sql` verifies the pinned Supabase platform boundary and
   establishes the credential-free governed role graph.
2. `schema.sql` creates the converged public catalog, including ownership, RLS,
   policies, constraints, functions, and ACLs.
3. `reference-seeds.sql` inserts only deterministic global reference data and
   verifies every seed payload.
4. `verify.sql` independently verifies the structural, role, RLS, cutover, and
   Boards contracts without depending on tenant or customer rows.

The package does not contain tenant data, users, provider credentials, secrets,
backup contents, live sequence values, an epoch marker, or Flyway history.
`public.sara_v1_epoch` is intentionally absent from `schema.sql`; the governed
runner creates it only after independent verification succeeds. The manifest's
top-level `sha256` is the SHA-256 of recursively key-sorted canonical JSON for
the manifest with that top-level field omitted.

## Provenance and reproduction

The schema was exported from the marker-free `verification_candidate` state of
an isolated PostgreSQL rehearsal. The target used the pinned image
`public.ecr.aws/supabase/postgres:17.6.1.074` at digest
`sha256:f6dd23c95fbc45779ad135b9d18a1e74ad1d70fa3212380e49bce91abea20bee`,
on a Docker internal network with no published port and no application worker.
Its explicit non-live database was `sara_v1_work`, database OID `16677`, on
system identifier `7684664267114528807`.

`provenance.generated.json` is the machine-generated source receipt. It binds
the isolated restore, source identity, raw schema export, exact cutover
manifest/upgrade/finalizer/verifier hashes, and both 20-table preservation
evidence files. `scripts/schema-v1/build-baseline-package.mjs --check` rejects
stale or hand-edited provenance and manifest data; no README text is a package
authority.
After finalization, the independent cutover verifier passed, all 20 protected
data projections matched the pre-cutover evidence exactly, all 31 pageinspect
routines denied browser/application execution, and the seven reviewed
Core-only relation boundaries matched their exact owner, ACL, RLS, and policy
contracts.

`schema.sql` was produced with PostgreSQL 17.6 `pg_dump --schema-only` for the
`public` schema and its four required dump-owned extensions. psql restriction
tokens were removed, a transaction boundary was added, and the file was
checked to contain no row-copy statements, inserts, sequence setters, epoch
marker, password verifier, or SCRAM material. `reference-seeds.sql` is the
byte-identical deterministic seed component previously verified by the
repository's reference-seed contract.

## Re-baselining 2026-10-05

`schema.sql`, `reference-seeds.sql` and `verify.sql` were re-cut so that the package alone builds
the state the original package plus the 61 Flyway migrations `V20260916000000`..`V20261005020000`
built. `rebaseline.generated.json` is the machine receipt; `provenance.generated.json` still
describes the original cutover lineage. Generator and rehearsal:
`scripts/schema-v1/rebaseline/` (`rehearse-a.sh`, `build-package.mjs`, `rehearse-b.sh`).

- `schema.sql` is the normalized PostgreSQL 17.6 dump of a disposable database built from this
  package itself (second generation), so dumping a fresh install reproduces it byte for byte.
- `reference-seeds.sql` is the prior file unchanged plus a `folded-rows` section with the 15 global
  rows the migrations inserted (ids and timestamps frozen from the source build).
- `verify.sql` is the registered-phase verifier the runner used to splice in after the last folded
  migration (boards either-owner, runtime boundary for the physical `contact` table), now native.
- `platform-and-roles.sql` is unchanged: no folded migration created or altered a role.

Registered clusters are re-registered in place with `scripts/db-v1/rebaseline-registration.sql`,
never rebuilt. The epoch stays `schema-v1`.

Regenerating the baseline is a reviewed cutover operation, not a routine
migration task. After this package is released, schema evolution belongs only
in a new immutable Flyway migration; do not rewrite a released payload or its
digest.
