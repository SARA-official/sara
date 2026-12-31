import type { Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import {
  PreparedRetrievalBranchProvider,
  RetrievalGatewayService,
} from '../retrieval/RetrievalGatewayService'
import { MemoryFirewallAtomicUnitShadowRuntime } from '../memory/MemoryFirewallAtomicUnitShadowRuntime'
import {
  createAtomicContextService,
  type AtomicContextAdmissionOptions,
  type AtomicContextReader,
  type AtomicContextV2Reader,
} from './AtomicContextService'
import {
  AtomicContextReadCapabilityHandler,
  createAtomicContextReadRoutingService,
} from './AtomicContextReadCapability'
import { AtomicUnitAssertionDeltaCompactionService } from './AtomicUnitAssertionDeltaCompactionService'
import {
  createAtomicUnitDurableMemoryProductionRuntime,
  type AtomicUnitDurableMemoryProductionRuntime,
} from './AtomicUnitDurableMemoryProductionRuntime'
import {
  AtomicUnitChatContextDualReadService,
  type AtomicUnitChatContextReader,
  type AtomicUnitChatContextShadowMetricStore,
} from './AtomicUnitChatContextDualReadService'
import { createAtomicUnitAu5RoutingService } from './AtomicUnitAu5Routing'
import {
  AtomicUnitRetrievalBranchService,
  AtomicUnitRetrievalGatewayHost,
  type AtomicAwareRetrievalGateway,
} from './AtomicUnitRetrievalBranchService'
import { AtomicUnitRolloutService } from './AtomicUnitRolloutService'
import { createAtomicUnitProductionRollout } from './AtomicUnitProductionRollout'
import { AtomicUnitCanonicalAgentContextInjectionService } from './AtomicUnitCanonicalAgentContextInjectionService'
import { AtomicUnitCanonicalAgentContextHost } from './AtomicUnitCanonicalAgentContextHost'
import {
  KyselyAtomicUnitChatOriginResolver,
  KyselyAtomicUnitChatContextSubjectResolver,
  ToolBrokerAtomicUnitChatContextRunRecorder,
} from './AtomicUnitChatContextBrokerRunRecorder'
import {
  AtomicUnitChatContextSemanticSource,
  type AtomicUnitChatContextBrokerRunRecorder,
  type AtomicUnitChatOriginResolver,
  type AtomicUnitChatContextSemanticFacade,
  type AtomicUnitChatContextSubjectResolver,
} from './AtomicUnitChatContextSemanticSource'
import { AtomicUnitSemanticResolutionFacade } from './AtomicUnitSemanticResolutionFacade'
import {
  createAtomicUnitProductionProjectionRuntime,
  type AtomicUnitProductionProjectionRuntime,
} from './AtomicUnitProductionProjectionRuntime'
import {
  AtomicUnitShadowMetricLogger,
  KyselyAtomicUnitChatContextReader,
  type AtomicUnitTelemetryLogger,
} from './AtomicUnitProductionAdapters'

export interface AtomicUnitProductionRuntime {
  rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
  routing: ReturnType<typeof createAtomicUnitAu5RoutingService>
  atomicContext: AtomicContextReader
  contextRead: AtomicContextReadCapabilityHandler
  chatContext: AtomicUnitChatContextDualReadService
  /** AU5 C11: the one Broker-owned semantic resolution behind chat context and canonical-agent context. */
  chatContextSemantic: AtomicUnitChatContextSemanticSource
  retrievalBranch: AtomicUnitRetrievalBranchService
  retrievalGateway: AtomicUnitRetrievalGatewayHost
  canonicalAgentContext: AtomicUnitCanonicalAgentContextInjectionService
  canonicalAgentContextHost: AtomicUnitCanonicalAgentContextHost | null
  compaction: AtomicUnitAssertionDeltaCompactionService
  projection: AtomicUnitProductionProjectionRuntime | null
  durableMemory: AtomicUnitDurableMemoryProductionRuntime | null
}

export interface AtomicUnitRuntimeCompositionInput {
  rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
  atomicContext: AtomicContextReader
  atomicChat: AtomicUnitChatContextReader
  /** The Retrieval Gateway; it executes the atomic branch itself when admitted. */
  retrieval: AtomicAwareRetrievalGateway
  shadowMetrics: AtomicUnitChatContextShadowMetricStore
  projection?: AtomicUnitProductionProjectionRuntime
  durableMemory?: AtomicUnitDurableMemoryProductionRuntime
  /** AU5 C11 collaborators; each defaults from `db` when omitted. */
  semanticFacade?: AtomicUnitChatContextSemanticFacade
  chatContextSubjects?: AtomicUnitChatContextSubjectResolver
  chatContextBrokerRuns?: AtomicUnitChatContextBrokerRunRecorder
  chatContextOrigins?: AtomicUnitChatOriginResolver
}

export function composeAtomicUnitProductionRuntime(
  input: AtomicUnitRuntimeCompositionInput,
  db?: Kysely<Database>
): AtomicUnitProductionRuntime {
  const routing = createAtomicUnitAu5RoutingService(input.rollout)
  const retrievalBranch = new AtomicUnitRetrievalBranchService(input.retrieval, routing)
  const canonicalAgentContext = new AtomicUnitCanonicalAgentContextInjectionService(routing)
  const chatContextSemantic = new AtomicUnitChatContextSemanticSource({
    routing,
    facade:
      input.semanticFacade ??
      ('readV2' in input.atomicContext
        ? new AtomicUnitSemanticResolutionFacade(input.atomicContext as AtomicContextV2Reader)
        : unavailableSemanticFacade),
    subjects:
      input.chatContextSubjects ?? (db ? new KyselyAtomicUnitChatContextSubjectResolver(db) : null),
    brokerRuns:
      input.chatContextBrokerRuns ??
      (db ? ToolBrokerAtomicUnitChatContextRunRecorder.forDatabase(db) : null),
    chatOrigins:
      input.chatContextOrigins ?? (db ? new KyselyAtomicUnitChatOriginResolver(db) : null),
  })
  const projection =
    input.projection ?? (db ? createAtomicUnitProductionProjectionRuntime(db) : null)
  const durableMemory =
    input.durableMemory ??
    (db
      ? createAtomicUnitDurableMemoryProductionRuntime(
          db,
          new MemoryFirewallAtomicUnitShadowRuntime(db)
        )
      : null)
  return Object.freeze({
    rollout: input.rollout,
    routing,
    atomicContext: input.atomicContext,
    contextRead: new AtomicContextReadCapabilityHandler(
      input.atomicContext,
      createAtomicContextReadRoutingService(input.rollout),
      undefined,
      db
    ),
    chatContext: new AtomicUnitChatContextDualReadService(
      input.atomicChat,
      input.shadowMetrics,
      routing
    ),
    chatContextSemantic,
    retrievalBranch,
    retrievalGateway: new AtomicUnitRetrievalGatewayHost(retrievalBranch),
    canonicalAgentContext,
    canonicalAgentContextHost: db
      ? new AtomicUnitCanonicalAgentContextHost(db, chatContextSemantic, canonicalAgentContext)
      : null,
    compaction: new AtomicUnitAssertionDeltaCompactionService(routing),
    projection,
    durableMemory,
  })
}

/**
 * A composition without a v2-capable context reader cannot resolve semantically; the source
 * reports it as a facade error so every consumer falls back to legacy with the exact reason.
 */
const unavailableSemanticFacade: AtomicUnitChatContextSemanticFacade = {
  async resolve() {
    throw new Error('ATOMIC_SEMANTIC_FACADE_UNAVAILABLE')
  },
}

const defaultTelemetry: AtomicUnitTelemetryLogger = {
  info(fields, message) {
    console.info(message, fields)
  },
}

export function createAtomicUnitProductionRuntime(
  db: Kysely<Database> = getDatabase(),
  telemetry: AtomicUnitTelemetryLogger = defaultTelemetry,
  clock: () => Date = () => new Date(),
  admission?: AtomicContextAdmissionOptions
): AtomicUnitProductionRuntime {
  const rollout = createAtomicUnitProductionRollout(db)
  const atomicContext = createAtomicContextService(db, clock, admission)
  // The prepared provider carries the atomic branch (C9's representation
  // bindings and embeddings) alongside sparse, dense, and graph; nothing else
  // has to be wired for the branch to have data.
  const retrieval = new RetrievalGatewayService(new PreparedRetrievalBranchProvider(db))
  return composeAtomicUnitProductionRuntime(
    {
      rollout,
      atomicContext,
      atomicChat: new KyselyAtomicUnitChatContextReader(db, atomicContext),
      retrieval,
      shadowMetrics: new AtomicUnitShadowMetricLogger(telemetry),
    },
    db
  )
}

let productionRuntime: AtomicUnitProductionRuntime | null = null
let knowledgeReadingRuntime: AtomicUnitProductionRuntime | null = null

/** `ignoreHistoryWindow` is for showing finished knowledge to a person. Processing leaves it out. */
export function getAtomicUnitProductionRuntime(
  db?: Kysely<Database>,
  clock?: () => Date,
  admission?: AtomicContextAdmissionOptions
): AtomicUnitProductionRuntime {
  if (db) return createAtomicUnitProductionRuntime(db, defaultTelemetry, clock, admission)
  if (admission?.ignoreHistoryWindow) {
    return knowledgeReadingRuntime ??= createAtomicUnitProductionRuntime(undefined, undefined, undefined, admission)
  }
  productionRuntime ??= createAtomicUnitProductionRuntime()
  return productionRuntime
}
