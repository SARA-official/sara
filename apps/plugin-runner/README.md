# Plugin runner package boundary

`@sara/plugin-runner` intentionally exports no runtime authority. Production composition remains
blocked until authenticated Core, hard-quota scratch, storage-authority, and process-ownership
adapters are available.

Files below `src/` form one package-internal reviewed composition graph. The supervisor is the only
production source that combines the broker registry, child protocol executor, claim lifecycle, and
atomic outcome boundary. The repository Plugin Platform boundary rejects every package-deep or
filesystem import of `src/**` and generated `dist/**` from outside this package. It also pins the
exact internal production import graph, so a new source or generated-output edge fails until it is
reviewed explicitly. The package `exports` map independently blocks those subpaths at runtime.
Internal router and supervisor composition types are not named exports; tests infer the private
constructor shape instead of turning structural ports into another package surface.

Runner-owned tests may import internal modules only through an exact reviewed importer-to-target
graph to verify pure protocol, broker, process, and supervisor mechanics. Shared test helpers expose
data fixtures and fake ports, never a nominal authority issuer or context factory. External imports
of `test/**` are closed by the same repository boundary as `src/**` and `dist/**`. There is
deliberately no broker barrel or test-only factory that a product consumer could reuse as
composition authority.

## TypeScript CI gate

Changes under `apps/plugin-runner/**` trigger the Plugin runner TypeScript CI job. That job runs
`pnpm --filter @sara/plugin-runner typecheck`.

## Runner service (TD-046 S3)

`src/main.ts` is the runner as its own process: it pulls claims from Core over the loopback runner
RPC (`/internal/plugin-runner/v1/*`, contract `@sara/plugin-contracts` `runner-rpc.ts`), runs each
through `RunnerSupervisor` in a child process, and commits the outcome back to Core. Build it with
`pnpm build:service` (esbuild, `dist/main.cjs`); dev CD builds it into dev-preview releases only.
The PM2 entry is `deploy/pm2.dev-preview.config.cjs` (`sara-plugin-runner-dev-preview`).

**Identity gap (S3 under PM2):** the runner and every plugin child run as root. The separate
process takes Core's secrets out of the runner's memory and environment; it does not stop a root
process reading them from disk. The runner logs `runner_identity_gap` at every start while no child
identity is configured.

**Dedicated identities (TD-046 S4, code ready, host ceremony pending):** under the internal preview systemd unit
(omitted from the self-hosted distribution) the runner runs as `sara-plugin-runner` with only
CAP_SETUID + CAP_SETGID, and with `SARA_PLUGIN_CHILD_CONTAINMENT=delegated-cgroup` plus
`PLUGIN_RUNNER_CHILD_USER=sara-plugin` every child is dropped by `setpriv` (groups, inheritable
and ambient capabilities cleared, `no_new_privs`) and placed in its own cgroup under the runner's
delegated subtree before any plugin code runs (the `--import` preload
`src/containment/child-preload.mjs` blocks until the runner confirms placement). A missing user,
missing capabilities, a root runner or a cgroup that is not the runner's own service refuse the
start with exit 78; there is no fallback. The maintainer's steps are in
`deploy/s4-host-ceremony-runbook.md`; the proofs P1-P6 are the host-gated
`test/containment/runner-identity.host.test.ts` (skipped unless `SARA_PLUGIN_IDENTITY_HOST_TESTS=1`,
both users and `/opt/node/bin/node` exist). The runner logs `runner_identity_separated` instead of
the gap.

Environment contract (`src/config.ts`; unknown `PLUGIN_RUNNER_*` keys and any secret-shaped key but
the runner's own token refuse startup with exit 78, naming keys, never values):

| Key                                        | Default                              | Notes                                           |
| ------------------------------------------ | ------------------------------------ | ----------------------------------------------- |
| `PLUGIN_RUNNER_ID`                         | required                             | lowercase UUID; bound by the PM2 entry          |
| `PLUGIN_RUNNER_CORE_BASE_URL`              | required                             | `http://127.0.0.1:<port>` or `[::1]`, literal   |
| `PLUGIN_RUNNER_CORE_TOKEN`                 | required (secret)                    | Core's `SARA_PLUGIN_RUNNER_CORE_TOKEN`, ≥ 32 B  |
| `PLUGIN_RUNNER_BUNDLE_ROOT`                | required                             | `<release>/plugins`; derived by the PM2 entry   |
| `PLUGIN_RUNNER_SCRATCH_ROOT`               | `$TMPDIR/sara-plugin-runner-scratch` | unenforced development scratch                  |
| `PLUGIN_RUNNER_MAX_CONCURRENT_INVOCATIONS` | 2 (1..16)                            | parallel claims in this process                 |
| `PLUGIN_RUNNER_IDLE_POLL_MS`               | 1000                                 | wait after an empty `claims/next`               |
| `PLUGIN_RUNNER_CORE_TIMEOUT_MS`            | 15000                                | per RPC                                         |
| `PLUGIN_RUNNER_LEASE_DURATION_MS`          | 30000                                | renewal at most half of it                      |
| `PLUGIN_RUNNER_LEASE_RENEWAL_MS`           | 5000                                 |                                                 |
| `PLUGIN_RUNNER_DRAIN_TIMEOUT_MS`           | 25000                                | SIGTERM: finish running attempts                |
| `PLUGIN_RUNNER_CANCEL_GRACE_MS`            | 10000                                | then cancel with `system_shutdown`              |
| `PLUGIN_RUNNER_MEMORY_LIMIT_MB`            | 256                                  | V8 heap per child                               |
| `SARA_PLUGIN_CHILD_CONTAINMENT`            | unset                                | `systemd-scope` (S1) or `delegated-cgroup` (S4) |
| `PLUGIN_RUNNER_CHILD_USER`                 | unset                                | S4 child user; needs `delegated-cgroup`         |
| `SARA_PLUGIN_CHILD_CONTAINMENT_OWNER`      | derived from the runner id           | `[a-z0-9]{1,16}`                                |
