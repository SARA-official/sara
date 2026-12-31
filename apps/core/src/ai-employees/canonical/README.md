# Canonical runtime on the Demo Hot development branch

One chat path starts at [index.ts](index.ts). No deleted orchestration code or
runtime fallback belongs here. The serving SHA is in Demo Hot health. Stable
owns its own release, schedules, general work and Proactive.

## Where work belongs

| Responsibility | Owning module |
| --- | --- |
| Turn order, model rounds and final answer | [coordinator](runtime/coordinator.ts) |
| Verified message, continuity, rules and capabilities | [start](start/prepareChatStart.ts) and [DB operations](../../db/operations/) |
| Principal, model setting and provider dispatch | [model](round/model.ts) and [dispatch](round/dispatch.ts) |
| Native SDK, server bindings and shortcuts | [program](sdk/chatProgram.ts), [host](sdk/sdkHost.ts) and [domain selectors](sdk/chatReads.ts) |
| Direct tools and program host execution | [broker](round/broker.ts) and [operation receipt](round/operations.ts) |
| Lease, cancellation, terminal SSE and durable answer | [session](session/index.ts), [stream](../../routes/chat/stream.ts) and [delivery](session/delivery.ts) |

The chat SDK and direct calls share the authorized executor. Keep SQL inside
server-owned typed operations. Program output cannot grant access, sign an
evidence receipt or commit a final answer. Read evidence is checked again
before sending it to the provider and before delivery.

## Workspace behavior

Ordinary Demo Hot use is real work. The web application and worker must never
assign test provenance or restrict writes based on the deployment. Real tests
may identify themselves. A thread list, owner ID, deployment age or turn count
must not decide whether a person gets the new chat start. Keep tenant isolation,
source permissions, NoAI, S83, revocation and human approval for mail.
