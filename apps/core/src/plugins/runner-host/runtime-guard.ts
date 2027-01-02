/**
 * Decides whether this Core process may host the runner-host probe route at all — a plugin
 * execution path a published release never takes.
 *
 * `NODE_ENV` cannot answer that question on its own: dev-preview (dev.hosted-sara.example) runs a
 * production build, so it reports `NODE_ENV=production` exactly like production Core, and a
 * `NODE_ENV`-only guard would keep the route hard-off on the one shared environment meant to
 * exercise it. The deployment identity lives in `SARA_RUNTIME_ENVIRONMENT`, but it is not set on
 * every process — production Core does not carry it — so its absence must never read as "not
 * production". The rule is therefore:
 *
 * - `SARA_RUNTIME_ENVIRONMENT` is exactly `dev` or `demo`: allowed.
 * - it is set to anything else (`production`, or a value this code does not know): refused.
 * - it is unset: the previous rule applies unchanged — refused when `NODE_ENV` is `production`,
 *   allowed on a local development or test process.
 *
 * Used by `routes/plugins-runner-host.ts` (`pluginRunnerHostAllowed`). Factored out on its own so a
 * second caller with the same question never has to reimplement it — not, currently, because
 * anything else calls it: `release-bundle.ts` does not build a missing bundle, on demand or
 * otherwise (Demo policy forbids it; see `PluginBundleNotBuiltError`).
 */
export function isDevelopmentOrDemoRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const runtimeEnvironment = env.SARA_RUNTIME_ENVIRONMENT?.trim()
  if (runtimeEnvironment) {
    return runtimeEnvironment === 'dev' || runtimeEnvironment === 'demo'
  }
  return env.NODE_ENV !== 'production'
}
