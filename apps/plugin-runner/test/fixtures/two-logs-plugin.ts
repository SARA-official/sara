import { definePlugin, runPluginProcess } from '@sara/plugin-sdk'

// F-1 (PLAT-204) real-composition fixture: exercises the SDK's sanctioned usage model — `ctx.log`
// issues one `runtime.log.v1` RPC per log line — by emitting TWO DIFFERENT same-method calls in
// one invocation. Before the child-stable operation tag entered the replay-stable idempotency
// key, the second call collided with the first on the method-only stable key and failed. The
// fixture is deterministic so an attempt retry re-executes the same per-method call sequence
// (tags 1 and 2) and the broker replays both committed results without duplicate side effects.
const plugin = definePlugin({
  handlers: {
    'fixture.run': async (_input, context) => {
      await context.log.info('first distinct log line', { line: 1 })
      await context.log.info('second distinct log line', { line: 2 })
      return { accepted: true }
    },
  },
})

void runPluginProcess(plugin).catch(() => {
  process.exitCode = 1
})
