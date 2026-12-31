# PLAT-004 adversarial plugin fixtures

These are executable or static adversarial bundles, not behavioral descriptions. Every fixture has
a manifest accepted by the two-phase `validatePluginManifestForActivation` boundary, a backend
module, a strict expected dispatch envelope, referenced locale or UI/migration files, and an active
harness assertion. Draft 2020-12 structural acceptance alone is intentionally insufficient.

| Fixture                 | Active W0 proof                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| hello-plugin            | child-process success, result hash, handler-key runtime registry                                             |
| crash-plugin            | non-zero child exit maps to `PLUGIN_RUNNER_CRASH` without killing the harness                                |
| infinite-loop-plugin    | deadline sends process-group `SIGTERM`, then `SIGKILL`                                                       |
| oversized-output-plugin | serialized stdout over 256 KiB is killed and rejected                                                        |
| db-escape-plugin        | public/cross-installation SQL, multi-statements, DDL, and `SET ROLE` are denied before DB access             |
| secret-log-plugin       | a brokered FD secret leak attempt is detected and redacted; captured bytes are never printed                 |
| ui-smoke-plugin         | HTTPS origin/source, hashed one-time nonce, expiry/revocation/bindings, tokenless URL, and sandbox negatives |
| migration-escape-plugin | traversal, checksum mismatch, `SET ROLE`, external schema, and destructive migration are rejected            |

The W0 harness deliberately does not claim the future production runner, database role, migration
engine, or browser integration exists. It proves the contract-level checks and uses real Node child
processes for crash, timeout/process-group kill, output limiting, and secret leak containment.
