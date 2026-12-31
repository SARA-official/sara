import { definePlugin, runPluginProcess, type PluginHandlerContext } from '@sara/plugin-sdk'

/**
 * The smallest plugin that is still a real one: it logs a line through the capability broker and
 * returns a value. It exists so the platform can be exercised end to end from the product — a Core
 * route triggers an invocation, the supervisor spawns this file as a detached child, and the value
 * returned below travels back through the result envelope to the caller.
 *
 * It deliberately uses no storage capability. `apps/plugin-runner/src/brokers/storage-policy.ts`
 * refuses any storage authority that was not composed with runtime nominal provenance, and the
 * development host that runs this plugin composes none. Avoiding the capability keeps that guard
 * untouched instead of working around it.
 */
/** Upper bound of `hold_ms`: well inside the host's 30 s invocation deadline. */
const MAX_HOLD_MS = 20_000

/**
 * `hold_ms` (optional, 0..20000) keeps the invocation running for that long before it returns, or
 * until the runner cancels it. It exists so the platform's lifecycle -- lease renewal, a runner
 * killed or drained mid-invocation, cancellation -- can be exercised with this real plugin (TD-046
 * S3). It never extends past the deadline and holds no resource while it waits.
 */
const holdFor = (input: unknown): number => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return 0
  const value = (input as Record<string, unknown>).hold_ms
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return 0
  return Math.min(value, MAX_HOLD_MS)
}

const hold = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (milliseconds === 0 || signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, milliseconds)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })

/**
 * Outcome of asking the broker for a secret, reduced to a status the result may carry. The resolved
 * reference itself (`sr1_…`) and any value never leave this function: the child only ever holds an
 * opaque, invocation-bound reference, and returning it would be refused by the result fence anyway.
 */
const secretStatus = async (
  context: PluginHandlerContext,
  key: string
): Promise<
  { status: 'resolved'; reference_kind: string } | { status: 'refused'; code: string }
> => {
  try {
    const reference = await context.capabilities.call(
      'secrets.get.v1',
      { key },
      { signal: context.signal, deadlineAt: Date.parse(context.invocation.deadline_at) }
    )
    return { status: 'resolved', reference_kind: reference.kind }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    return { status: 'refused', code: typeof code === 'string' ? code : 'unknown' }
  }
}

const wantsSecret = (input: unknown): boolean =>
  typeof input === 'object' &&
  input !== null &&
  !Array.isArray(input) &&
  (input as Record<string, unknown>).try_secret === true

const plugin = definePlugin({
  handlers: {
    'probe.run': async (input, context) => {
      const deadlineAt = Date.parse(context.invocation.deadline_at)
      await hold(holdFor(input), context.signal)
      await context.log.write('info', 'MVP-light probe plugin ran inside its own child process.', {
        dispatch_id: context.invocation.dispatch_id,
        attempt_id: context.invocation.attempt_id,
      })
      await context.capabilities.call(
        'runtime.log.v1',
        { level: 'info', message: 'MVP-light probe plugin called runtime.log.v1.' },
        { signal: context.signal, deadlineAt }
      )
      return {
        plugin: 'mvp-light-probe',
        handler: 'probe.run',
        echoed_input: input,
        process_id: process.pid,
        runtime_api_version: context.invocation.runtime_api_version,
        // Negative probe: `probe.run` is not in PROBE_TOKEN's `usage`, so this must be refused.
        ...(wantsSecret(input) ? { secret: await secretStatus(context, 'PROBE_TOKEN') } : {}),
      }
    },
    /**
     * PLG-L02: echoes the installation's effective setting `greeting` and proves the declared secret
     * PROBE_TOKEN is resolvable by the broker for this handler, without ever returning it.
     */
    'probe.config': async (_input, context) => {
      const settings = context.invocation.settings
      const greeting =
        typeof settings === 'object' && settings !== null && !Array.isArray(settings)
          ? (settings as Record<string, unknown>).greeting
          : undefined
      return {
        plugin: 'mvp-light-probe',
        handler: 'probe.config',
        greeting: typeof greeting === 'string' ? greeting : null,
        secret: await secretStatus(context, 'PROBE_TOKEN'),
      }
    },
  },
})

void runPluginProcess(plugin).catch(() => {
  process.exitCode = 1
})
