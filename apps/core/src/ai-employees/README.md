# apps/core/src/ai-employees

This README reflects the canonical runtime layout as of 2026-07-16.

## Purpose

AI Employee runtime policy, dispatch, source contracts, and the canonical Canonical agent runtime implementation.

## Subfolders

- `canonical/` - The only executable AI Employee runtime (the folder was named `canonical-agent/` earlier). It supports five source types: chat, task, chore, research, and routine (`canonical/sources/types.ts`).

Versions A-D remain valid historical identifiers in persisted audit records, but their executable
implementations and selection surfaces have been retired.

## Files

- `agentTrigger.ts` - TypeScript source module for agent trigger. Exports/symbols: `AgentTriggerDispatchResult`, `AgentTriggerHeartbeatInput`, `AiEmployeeRuntimeReentryResult`, `buildDueSessionQueueJobId`, `buildTaskQueueJobId`, `enqueueAiEmployeeRun`, `enqueueDueSession`, `loadCandidateTasks`, `loadDueSessions`, `loadLatestTaskActor`, `loadLatestTaskCommentActor`, `loadTriggerRow`, `processAiEmployeeHeartbeat`, `processAiEmployeeRuntimeReentry`, `processOneTask`, `upsertTriggerRow`, `verifyRecentSelfMutation`.
- `registry.ts` - Historical metadata, Canonical agent runtime defaults, runtime validation, and compatibility upgrading.
- `sourceAdapter.ts` - Version-neutral source contracts shared by the canonical runtime.
- `types.ts` - TypeScript source module for types. Exports/symbols: `AgentLoopRunInput`, `AgentLoopRunResult`, `AgentLoopRunSource`, `AgentLoopSessionType`, `AgentLoopSourceEntityType`, `AgentLoopSourceType`, `AgentLoopStrategy`, `AgentLoopVersionId`, `AgentLoopVersionRecord`.

## Functions And Exports

- `agentTrigger.ts`: `AgentTriggerDispatchResult`, `AgentTriggerHeartbeatInput`, `AiEmployeeRuntimeReentryResult`, `buildDueSessionQueueJobId`, `buildTaskQueueJobId`, `enqueueAiEmployeeRun`, `enqueueDueSession`, `loadCandidateTasks`, `loadDueSessions`, `loadLatestTaskActor`, `loadLatestTaskCommentActor`, `loadTriggerRow`, `processAiEmployeeHeartbeat`, `processAiEmployeeRuntimeReentry`, `processOneTask`, `upsertTriggerRow`, `verifyRecentSelfMutation`
- `registry.ts`: `agentLoopStrategies`, `agentLoopVersions`, `defaultAgentLoopVersionId`, `defaultNewChatAgentLoopVersionId`, `defaultNewTaskAgentLoopVersionId`, `getAgentLoopStrategy`, `getDefaultAgentLoopVersionId`, `getDefaultNewChatAgentLoopVersionId`, `getDefaultNewTaskAgentLoopVersionId`, `isAgentLoopVersionId`, `isRunnableAgentLoopVersionId`, `listAgentLoopVersions`, `listRunnableAgentLoopVersions`, `resolveRunnableAgentLoopVersionId`
- `types.ts`: `AgentLoopRunInput`, `AgentLoopRunResult`, `AgentLoopRunSource`, `AgentLoopSessionType`, `AgentLoopSourceEntityType`, `AgentLoopSourceType`, `AgentLoopStrategy`, `AgentLoopVersionId`, `AgentLoopVersionRecord`
