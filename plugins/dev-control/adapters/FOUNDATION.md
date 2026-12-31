# Engine adapter foundation

This development-only parser branch recognizes only the package-owned DEV-502 Claude and DEV-503
Codex structured fixture profiles, but deliberately grants no host execution until the containment
prerequisite below is supplied. Each offline profile match requires the exact absolute executable
path, executable SHA-256, raw version stdout SHA-256, empty raw version stderr, raw help stdout
SHA-256, and empty raw help stderr as one indivisible tuple. The fixture versions are deliberately
non-production identifiers; no installed Claude or Codex release is enabled by this foundation.

DEV-502 and DEV-503 integrations must preserve these invariants while adding their reviewed
engine-specific transports:

- revoke only the selected engine grant before every re-probe I/O;
- generation-fence each engine so a superseded probe cannot continue or restore a stale grant, and
  executions revalidate the exact epoch-bound grant immediately before spawn and before return;
- reject unknown executable bytes before spawning them;
- bind exact raw version and capability evidence before granting effects;
- preserve the runtime-nominal host authority, canonical root and executable identity fencing,
  allowlisted environment, fixed argument arrays, `shell: false`, and bounded streams;
- keep probe and command execution unavailable before spawn until deployment supplies a
  package-owned, kernel-bound containment authority that survives launcher crashes, binds cleanup
  to the original process tree, terminates the whole tree on abort, timeout, output limit, or crash,
  and proves that no descendant remains before a result can settle; a reapable numeric PID/PGID,
  wrapper exit, or process-group polling is not that proof, and unresolved or broad PID targets must
  never be signaled;
- snapshot and pin every protected configuration-path ancestor from its fixed package-owned path
  through the trusted filesystem root, rejecting symlinks, writable ancestry, or identity drift
  before authority minting; protected-root and executable ancestry retain the same invariant;
- union engine-specific transports and tests without restoring the obsolete generic fixture profile
  as a text or production-version fallback, or exposing an internal issuer, process seam, or public
  package deep import.

The adapter host contract is Linux/Node 22 with a trusted, non-writable package deployment. Process
groups alone are not a sufficient containment boundary. DEV-502 and DEV-503 must not enable host
effects until the required kernel-bound authority is implemented and reviewed; absence or failure
of that authority is a pre-spawn fail-closed result, not a portability fallback.
