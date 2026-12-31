# `@sara/plugin-sdk`

Backend plugins register handlers by manifest handler key. The manifest handler `export` field is
pack-time linkage metadata and is never a runtime registry key.

```ts
import { definePlugin, runPluginProcess } from '@sara/plugin-sdk'

const plugin = definePlugin({
  handlers: {
    'hello.run': async (input, context) => {
      await context.log.info('Hello handler invoked')
      return { input }
    },
  },
})

void runPluginProcess(plugin)
```

Capability calls are method-specific. Secrets are returned only as opaque references and may be
used only in the structured Bearer authorization position of `network.fetch.v1`:

```ts
const secretReference = await context.capabilities.call('secrets.get.v1', {
  key: 'SERVICE_TOKEN',
})
const response = await context.capabilities.call('network.fetch.v1', {
  url: 'https://service.example/v1/items',
  authorization: { scheme: 'bearer', secret_reference: secretReference },
})
```

The SDK validates response correlation, the method-specific result, and the reference's invocation
context. It never exposes plaintext, resolves a reference, or claims that a structurally valid
reference was issued. Only the broker's private per-attempt issuance registry may authorize and
resolve the reference. Encoded or transformed handles are ordinary, non-resolvable data; raw
authorization, proxy-authorization, and cookie headers are rejected by the strict request schema.

The process bootstrap accepts exactly one newline-terminated JSON invocation on stdin and emits
exactly one newline-terminated JSON result on stdout. Brokered capability requests use
length-prefixed UTF-8 JSON frames on FD 3 and responses use the same framing on FD 4. Plugins do
not receive database, network, secret, or Core access outside those brokered methods.
