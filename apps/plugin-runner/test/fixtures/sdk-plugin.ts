import { definePlugin, runPluginProcess } from '@sara/plugin-sdk'
import type { SecretReferenceV1 } from '@sara/plugin-contracts'

const plugin = definePlugin({
  handlers: {
    'fixture.run': async (input, context) => {
      if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
        if (input.unsettledCapability === true) {
          void context.capabilities
            .call(
              'runtime.log.v1',
              { level: 'info', message: 'Broker intentionally ignores abort.' },
              { signal: context.signal, deadlineAt: Date.parse(context.invocation.deadline_at) }
            )
            .catch(() => undefined)
          await new Promise((resolve) => setTimeout(resolve, 250))
          return { handlerCompleted: true }
        }
        if (input.useOpaqueSecretBearer !== true && input.useProvidedSecretBearer !== true) {
          await context.capabilities.call(
            'runtime.log.v1',
            { level: 'info', message: 'SDK fixture invoked.' },
            { signal: context.signal, deadlineAt: Date.parse(context.invocation.deadline_at) }
          )
          return { accepted: true }
        }
        const secretResult =
          input.useProvidedSecretBearer === true
            ? (input.secretReference as SecretReferenceV1)
            : await context.capabilities.call(
                'secrets.get.v1',
                { key: 'FIXTURE_SECRET' },
                { signal: context.signal, deadlineAt: Date.parse(context.invocation.deadline_at) }
              )
        if (
          typeof secretResult !== 'object' ||
          secretResult === null ||
          Array.isArray(secretResult) ||
          secretResult.reference_version !== 1 ||
          secretResult.kind !== 'secret_handle' ||
          typeof secretResult.handle_id !== 'string' ||
          'value' in secretResult
        ) {
          throw new Error('Fixture secret response is invalid.')
        }
        const networkResult = await context.capabilities.call(
          'network.fetch.v1',
          {
            url: 'https://api.example.test/v1',
            authorization: { scheme: 'bearer', secret_reference: secretResult },
          },
          { signal: context.signal, deadlineAt: Date.parse(context.invocation.deadline_at) }
        )
        return { accepted: true, networkResult }
      }
      return context.capabilities.call(
        'runtime.log.v1',
        { level: 'info', message: 'SDK fixture invoked.' },
        { signal: context.signal, deadlineAt: Date.parse(context.invocation.deadline_at) }
      )
    },
  },
})

void runPluginProcess(plugin).catch(() => {
  process.exitCode = 1
})
