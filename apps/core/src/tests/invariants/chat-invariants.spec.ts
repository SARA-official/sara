import { access, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { renderCanonicalAgentChatPrompt } from '../../ai-employees/canonical/sources/chat/prompt'
import { resolveCanonicalAgentToolSurface } from '../../ai-employees/canonical/tools/surfaces/resolver'
import { resolveEvidenceResearchCoverageGoal } from '../../workplanner/EvidenceResearchPlanBuilder'

const coreRoot = process.cwd()

async function source(path: string): Promise<string> {
  return readFile(resolve(coreRoot, path), 'utf8')
}

describe('Chat invariant: runtime boundary', () => {
  it('does not execute the complete Evidence Research service inline', async () => {
    const executor = await source(
      'src/ai-employees/canonical/tools/executor/evidenceResearchTools.ts'
    )
    expect(executor).not.toMatch(/services\/EvidenceResearchService/)
    expect(executor).not.toMatch(/new\s+EvidenceResearchService/)
    expect(executor).not.toMatch(/execution_strategy:\s*['"]legacy_inline['"]/)
  })

  it('contains no production high-level business classifier', async () => {
    const classifier = resolve(coreRoot, 'src/toolbroker/harness/ChatHighLevelRouteClassifier.ts')
    await expect(access(classifier)).rejects.toThrow()

    const loop = await source('src/ai-employees/canonical/runtime/loop.ts')
    expect(loop).not.toMatch(/ChatHighLevelRouteClassifier/)
    expect(loop).not.toMatch(/buildPrimaryModelChatToolSurface/)
    expect(loop).not.toMatch(/high_level_route_enforcement/)
  })

  it('persists trusted ingress and worker provenance on the turn and foreground run', async () => {
    const worker = await source('src/workers/factories/aiEmployeeWorkers.ts')
    const loopLifecycle = await source('src/ai-employees/canonical/runtime/loopLifecycle.ts')

    expect(worker).toMatch(/chatTurnLifecycleService\.recordRuntimeProvenance/)
    expect(worker).toMatch(/ingressEnvironment:\s*runtimeProvenance\.ingressEnvironment/)
    expect(worker).toMatch(/workerReleaseSha:\s*runtimeProvenance\.workerReleaseSha/)
    expect(loopLifecycle).toMatch(/ingress_environment:\s*input\.ingressEnvironment/)
    expect(loopLifecycle).toMatch(/last_worker_release_sha:\s*input\.workerReleaseSha/)
  })
})

describe('Chat invariant: Broker-only semantic reads', () => {
  it('exposes only exact admitted Broker routes and no raw or unowned semantic read handlers', () => {
    const surface = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      tenantId: '00000000-0000-4000-8000-000000000001',
      capabilities: {
        toolBrokerConnectorReadsReady: true,
        toolBrokerHarnessReady: true,
        toolBrokerBriefReady: true,
        opportunityResearchReady: true,
        caseResearchReady: true,
        opportunityResearchChatBindingReady: true,
        caseResearchChatBindingReady: true,
        memoryFirewallReady: true,
        atomicUnitChatShadowReady: true,
      },
    })
    const names = surface.tools.map((tool) => tool.name)

    expect(names).toEqual(
      expect.arrayContaining([
        'get_my_capabilities',
        'chat_message_create',
        'connected_system_read',
        'connected_result_read',
        'connected_system_operations_list',
        'connected_record_find',
        'source_summary_create',
        'connected_search_status_read',
        'connected_search_cancel',
        'opportunity_research',
        'evidence_dossier_create',
      ])
    )
    expect(names).not.toEqual(
      expect.arrayContaining([
        'email_message_search',
        'email_retrieval_search',
        'evidence_research_start',
        'source_chain_trace',
        'signature_status_verification',
        'evidence_dossier_get',
        'item_open_questions_read',
        'uconnector_connection_action',
        'document_find',
        'document_text_read',
        'web_search',
        'web_page_read',
      ])
    )

    for (const [toolName, capabilityId] of [
      ['opportunity_research', 'opportunity.research'],
      ['evidence_dossier_create', 'case.research'],
    ] as const) {
      const tool = surface.tools.find((candidate) => candidate.name === toolName)!
      const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>
      expect(properties.capability_id?.const).toBe(capabilityId)
      expect(properties.capability_version?.const).toBe('1.0.0')
      expect(tool.inputSchema.required).toEqual(
        expect.arrayContaining(['capability_id', 'capability_version'])
      )
    }

    const unboundNames = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      tenantId: '00000000-0000-4000-8000-000000000001',
      capabilities: {
        toolBrokerHarnessReady: true,
        opportunityResearchReady: true,
        caseResearchReady: true,
      },
    }).tools.map((tool) => tool.name)
    expect(unboundNames).not.toEqual(
      expect.arrayContaining(['opportunity_research', 'evidence_dossier_create'])
    )
  })

  it('contains no raw-connector restoration branch in the Chat source adapter', async () => {
    const adapter = await source('src/ai-employees/canonical/sources/index.ts')
    const context = await source('src/ai-employees/canonical/sources/chat/context.ts')

    expect(adapter).not.toMatch(/shouldExposeCanonicalAgentRawConnectorTool/)
    expect(adapter).not.toMatch(/rawConnectorExposed/)
    expect(context).not.toMatch(/tool_broker_fallback_policy/)
    expect(context).not.toMatch(/buildCanonicalAgentRawConnectorFallbackPolicy/)
  })

  it('does not advertise unbound top-level specialized cards through the model prompt', () => {
    const toolDefinitions = resolveCanonicalAgentToolSurface({
      sourceType: 'chat',
      tenantId: '00000000-0000-4000-8000-000000000001',
      capabilities: {
        toolBrokerConnectorReadsReady: true,
        toolBrokerHarnessReady: true,
        toolBrokerBriefReady: true,
        opportunityResearchReady: true,
        caseResearchReady: true,
        memoryFirewallReady: true,
        atomicUnitChatShadowReady: true,
      },
    }).tools
    const prompt = renderCanonicalAgentChatPrompt({
      context: {
        loadedAt: new Date('2026-07-26T12:00:00.000Z'),
        agent: { name: 'SARA' },
        currentInteraction: null,
        transcript_messages: [],
        mail_source_identities: [],
        uconnector_connections: [],
        selected_tool_hints: [],
        chat_uploads: [],
        tool_broker_manifest: {
          capabilities: [],
          opportunity_research: {
            id: 'opportunity.research',
            available: true,
            tool: 'opportunity_research',
          },
          evidence_dossier_create: {
            id: 'case.research',
            available: true,
            tool: 'evidence_dossier_create',
          },
          memory_firewall: {
            id: 'memory.firewall',
            available: true,
            tool: 'knowledge_entry_propose',
          },
        },
      } as any,
      toolDefinitions,
    })

    expect(prompt).not.toContain('<evidence_research_capability>')
    expect(prompt).not.toContain('this block cannot offer the durable research path as callable')
    const nativeCatalog = prompt.split('\n').find((line) => line.startsWith('- core tools: '))
    expect(nativeCatalog).toBeDefined()
    const coreNames = nativeCatalog!.slice('- core tools: '.length).split(', ')
    expect(coreNames).toContain('connected_system_read')
    const directory = prompt.split('## Capability directory\n')[1]?.split('\n## ')[0]
    expect(directory).toBeDefined()
    const directoryNames = [...directory!.matchAll(/^([a-z][a-z0-9_]*): /gmu)].map((match) => match[1])
    expect(directoryNames).toContain('workspace_read')
    expect(prompt).not.toContain('<opportunity_research_capability>')
    expect(prompt).not.toContain('<case_research_capability>')
    expect(prompt).not.toContain('<memory_firewall_capability>')
    // Withheld tools must remain named as unavailable; they must not be advertised as callable.
    const callableNames = [
      ...coreNames,
      ...directoryNames,
      ...toolDefinitions.map((tool) => tool.name),
    ]
    for (const name of ['opportunity_research', 'evidence_dossier_create', 'knowledge_entry_propose']) {
      expect(callableNames).not.toContain(name)
    }

  })

  it('does not allow a Chat semantic read to continue without a durable Broker session', async () => {
    const executor = await source('src/ai-employees/canonical/tools/executor/toolBrokerTools.ts')
    expect(executor).not.toMatch(/completed without a durable Tool Broker session/)
    expect(executor).not.toMatch(/A durable follow-up session improves the experience/)
    expect(executor).toMatch(/TOOL_BROKER_SESSION_REQUIRED/)

    const briefExecutor = await source(
      'src/ai-employees/canonical/tools/executor/toolBrokerBriefTools.ts'
    )
    expect(briefExecutor).toMatch(/TOOL_BROKER_SESSION_REQUIRED/)
    expect(briefExecutor).toMatch(/markBrokerRunActive/)

    for (const executorPath of [
      'src/ai-employees/canonical/tools/executor/opportunityResearchTools.ts',
      'src/ai-employees/canonical/tools/executor/caseResearchTools.ts',
    ]) {
      const researchExecutor = await source(executorPath)
      expect(researchExecutor).toMatch(/TOOL_BROKER_SESSION_REQUIRED/)
      expect(researchExecutor).toMatch(/toolBrokerSessionId/)
      expect(researchExecutor).toMatch(/capabilityGraphSnapshotId/)
      expect(researchExecutor).toMatch(/getSnapshotById/)
      expect(researchExecutor).toMatch(/rollout\?\.execution_allowed\s*!==\s*true/)
      expect(researchExecutor).toMatch(/owner\.capability_id/)
      expect(researchExecutor).toMatch(/owner\.capability_version/)
      expect(researchExecutor).toMatch(/owner\.owner_module/)
      expect(researchExecutor).toMatch(/owner\.exposure\s*===\s*['"]runtime['"]/)
      expect(researchExecutor).toMatch(/owner\.execution_entrypoints\.length\s*===\s*1/)
      expect(researchExecutor).toMatch(/owner\.execution_entrypoints\[0\]/)
    }
  })
})

describe('Chat invariant: LLM-owned exhaustive evidence semantics', () => {
  it('keeps deterministic code out of search vocabulary, relevance, and assistant fallback prose', async () => {
    const builder = await source('src/workplanner/EvidenceResearchPlanBuilder.ts')
    const executor = await source('src/workplanner/EvidenceResearchWorkPlannerNodeExecutors.ts')
    const modelStages = await source(
      'src/services/evidence-research/EvidenceResearchModelStages.ts'
    )
    const assetExecutor = await source('src/workplanner/AssetExtractionWorkPlannerNodeExecutor.ts')
    const aiService = await source('src/services/AIService.ts')
    const handoff = await source('src/workplanner/WorkPlannerChatHandoffService.ts')

    expect(builder).toMatch(/evidenceResearchFallbackSearchTerms[\s\S]*return \[\]/)
    expect(builder).not.toMatch(/LOW_SIGNAL_RETRIEVAL_TERMS|SYNTHESIS_STOP_WORDS/)
    expect(modelStages).toMatch(/async planRequest\(/)
    expect(modelStages).toMatch(/async evaluateEvidence\(/)
    expect(modelStages).toMatch(/async discoverFrontier\(/)
    expect(modelStages).toContain("name: 'submit_evidence_frontier'")
    expect(modelStages).toContain('tools: [EVIDENCE_FRONTIER_CONTRACT_TOOL]')
    expect(modelStages).toContain('requiredToolName: EVIDENCE_FRONTIER_CONTRACT_TOOL.name')
    expect(modelStages).toContain("name: 'submit_evidence_review'")
    expect(modelStages).toContain('requiredToolName: EVIDENCE_REVIEW_CONTRACT_TOOL.name')
    expect(aiService).toContain("tool_choice: { type: 'tool', name: input.requiredToolName }")
    expect(aiService).toContain("type: 'function'")
    expect(aiService).toContain('function: { name: input.requiredToolName }')
    expect(modelStages).toMatch(/Independently review an evidence-research answer/)
    expect(modelStages).not.toMatch(
      /DeterministicEvidenceResearchAnswerSynthesizer|renderDeterministicSynthesis|deterministicReductionChunk/
    )
    expect(modelStages).not.toContain('## Source references')
    expect(handoff).not.toContain('deterministicEvidenceResearchFallback')
    expect(handoff).not.toContain('No evidence-backed finding was available')
    expect(executor).toMatch(
      /const identity = digest\(`\$\{partition\.partition_key\}:\$\{asset\.asset_version_id\}`\)/
    )
    expect(assetExecutor).toContain("reason: 'terminal_preparation_failure'")
    expect(assetExecutor).toContain('unavailable_assets: failed.length')
  })

  it('hands the independently reviewed Evidence Research answer to Chat without another transformation', async () => {
    const selection = await source('src/services/evidence-research/ResearchSynthesisSelection.ts')
    const modelStages = await source(
      'src/services/evidence-research/EvidenceResearchModelStages.ts'
    )
    const handoff = await source('src/workplanner/WorkPlannerChatHandoffService.ts')

    expect(selection).toMatch(
      /export function normalizeEvidenceResearchDeliveryText\(value: unknown\): string \| null/
    )
    expect(modelStages).toMatch(
      /const normalized = normalizeEvidenceSynthesisCitations\([\s\S]*normalizeEvidenceResearchDeliveryText[\s\S]*const deliveryAnswer = normalized\.answer[\s\S]*proposed_answer: deliveryAnswer[\s\S]*answer: deliveryAnswer/
    )
    expect(handoff).toMatch(
      /import\s*\{\s*normalizeEvidenceResearchDeliveryText,?\s*\}\s*from ['"]\.\.\/services\/evidence-research\/ResearchSynthesisSelection['"]/
    )
    expect(countOccurrences(handoff, 'normalizeEvidenceResearchDeliveryText(')).toBe(1)
    expect(handoff).toMatch(
      /answer: normalizeEvidenceResearchDeliveryText\(source\.answer\)[\s\S]*finalizeBackgroundDependencyResult\(\{[\s\S]*content: evidenceFinal\.answer/
    )
    expect(handoff).not.toMatch(/boundedText\(evidenceFinal\?\.answer/)
  })

  it('resolves research depth and requires visible scope and an offer of full research', async () => {
    expect(resolveEvidenceResearchCoverageGoal({})).toBe('sufficient')
    expect(resolveEvidenceResearchCoverageGoal({ mode: 'standard' })).toBe('sufficient')
    expect(resolveEvidenceResearchCoverageGoal({ requested: 'exhaustive' })).toBe('exhaustive')
    expect(resolveEvidenceResearchCoverageGoal({ mode: 'exhaustive' })).toBe('exhaustive')
    expect(resolveEvidenceResearchCoverageGoal({ selectedCandidateRefs: ['ref-1'] })).toBe(
      'targeted'
    )
    expect(resolveEvidenceResearchCoverageGoal({ selectedMessageIds: ['message-1'] })).toBe(
      'targeted'
    )

    const stages = await source('src/services/evidence-research/EvidenceResearchModelStages.ts')
    const synthesis = stages.match(/Synthesize the durable evidence dossier[\s\S]*?\]\.join/)?.[0]
    const review = stages.match(/Independently review an evidence-research answer[\s\S]*?\]\.join/)?.[0]
    expect(synthesis).toContain('name searched and unsearched mailboxes or branches')
    expect(review).toContain('hides coverage limitations')
    expect(synthesis).toMatch(/offer[^.]*\b(?:full|exhaustive) research\b/i)
  })
})

function countOccurrences(value: string, marker: string): number {
  return value.split(marker).length - 1
}

function assertAtMostOccurrences(
  value: string,
  marker: string,
  maximum: number,
  label: string
): void {
  const actual = countOccurrences(value, marker)
  if (actual > maximum) {
    throw new Error(`${label}: expected at most ${maximum} occurrence(s), found ${actual}`)
  }
}

const retiredCanonicalChatMarkers = [
  'parseIntent',
  'shouldUseDeterministicCoreEnginePath',
  'localizedLabel',
  'buildWorkspaceBriefFallbackText',
  'isWorkspaceFollowupQuery',
  'formatWorkspaceFollowupFromAnchor',
  'isLatestCreatedTaskFollowup',
  'isGoalQuery',
  'isHatContextQuery',
  'buildActiveHatGoalsResponse',
  'buildFastPathReply',
  'applyComposePolicy',
  'isLowSignalChatOutput',
  'buildLowSignalFallbackText',
  'generateGroundedSynthesis',
  'classifyEmailTheme',
  'buildDeterministicWorkspaceInsight',
  'inferChatIntentClass',
  'capabilityEngineService',
  'shouldLoadWorkspaceTasks',
  'looksWorkspaceRecencyRequest',
  'isConversationalWorkspaceBriefQuery',
  'resolveInjectedTools',
  'formatExternalProviderUnavailable',
  'coreEngine.execute',
  'coreengine/coreEngine',
  'SearchService',
  'services/SearchService',
  'sidecarFacadeService',
  'services/SidecarFacadeService',
  'shouldSearchWeb',
  'performWebSearch',
  'buildDeterministicNewsDigest',
  'deterministic_intent',
] as const

function assertRetiredCanonicalChatMarkersAbsent(stream: string): void {
  for (const marker of retiredCanonicalChatMarkers) {
    assertAtMostOccurrences(stream, marker, 0, `retired canonical Chat marker ${marker}`)
  }
}

function isCallNamed(node: ts.Node, name: string): boolean {
  let found = false

  const visit = (candidate: ts.Node): void => {
    if (found) return
    if (
      ts.isCallExpression(candidate) &&
      ts.isIdentifier(candidate.expression) &&
      candidate.expression.text === name
    ) {
      found = true
      return
    }
    ts.forEachChild(candidate, visit)
  }

  visit(node)
  return found
}

function containsStringLiteral(node: ts.Node, value: string): boolean {
  let found = false

  const visit = (candidate: ts.Node): void => {
    if (found) return
    if (ts.isStringLiteral(candidate) && candidate.text === value) {
      found = true
      return
    }
    ts.forEachChild(candidate, visit)
  }

  visit(node)
  return found
}

function canonicalAdmissionViolations(stream: string): string[] {
  const file = ts.createSourceFile(
    'stream.ts',
    stream,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const runtimeStatements: ts.VariableStatement[] = []
  const guards: ts.IfStatement[] = []
  const waits: ts.CallExpression[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isVariableStatement(node)) {
      const ownsCanonicalRuntimeLoad = node.declarationList.declarations.some(
        (declaration) =>
          ts.isIdentifier(declaration.name) &&
          declaration.name.text === 'canonicalAgentRuntime' &&
          Boolean(declaration.initializer?.getText(file).includes('loadCanonicalAgentChatRuntime('))
      )
      if (ownsCanonicalRuntimeLoad) runtimeStatements.push(node)
    }

    if (
      ts.isIfStatement(node) &&
      ts.isPrefixUnaryExpression(node.expression) &&
      node.expression.operator === ts.SyntaxKind.ExclamationToken &&
      ts.isIdentifier(node.expression.operand) &&
      node.expression.operand.text === 'canonicalAgentRuntime'
    ) {
      guards.push(node)
    }

    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'waitForCanonicalAgentChatReply'
    ) {
      waits.push(node)
    }

    ts.forEachChild(node, visit)
  }
  visit(file)

  const violations: string[] = []
  if (runtimeStatements.length !== 1) {
    violations.push(
      `expected one canonical runtime admission load, found ${runtimeStatements.length}`
    )
  }
  if (guards.length !== 1) {
    violations.push(`expected one fail-closed canonical runtime guard, found ${guards.length}`)
  }
  if (waits.length !== 1) {
    violations.push(`expected one canonical reply wait, found ${waits.length}`)
  }

  const runtimeStatement = runtimeStatements[0]
  const guard = guards[0]
  if (runtimeStatement && guard) {
    if (runtimeStatement.parent !== guard.parent || !ts.isBlock(runtimeStatement.parent)) {
      violations.push('canonical runtime load and fail-closed guard must share one block')
    } else {
      const statements = runtimeStatement.parent.statements
      const runtimeIndex = statements.indexOf(runtimeStatement)
      const guardIndex = statements.indexOf(guard)
      if (guardIndex !== runtimeIndex + 1) {
        violations.push(
          'fail-closed canonical runtime guard must immediately follow admission load'
        )
      }
    }

    if (!ts.isBlock(guard.thenStatement)) {
      violations.push('fail-closed canonical runtime guard must use a block')
    } else {
      if (!guard.thenStatement.statements.some((statement) => ts.isReturnStatement(statement))) {
        violations.push('fail-closed canonical runtime guard must return')
      }
      if (!isCallNamed(guard.thenStatement, 'finishSSE')) {
        violations.push('fail-closed canonical runtime guard must finish the SSE response')
      }
      if (!isCallNamed(guard.thenStatement, 'closeTelemetrySession')) {
        violations.push('fail-closed canonical runtime guard must close telemetry')
      }
      if (!containsStringLiteral(guard.thenStatement, 'CHAT_CANONICAL_RUNTIME_NOT_AVAILABLE')) {
        violations.push('fail-closed canonical runtime guard must emit its typed error code')
      }
    }

    if (waits.some((wait) => wait.getStart(file) < guard.end)) {
      violations.push('canonical reply wait must occur only after the fail-closed guard')
    }
  }

  return violations
}

function removeCanonicalAdmissionReturn(stream: string): string {
  const file = ts.createSourceFile(
    'stream.ts',
    stream,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
  const returnStatements: ts.ReturnStatement[] = []

  const visit = (node: ts.Node): void => {
    if (returnStatements.length > 0) return
    if (
      ts.isIfStatement(node) &&
      ts.isPrefixUnaryExpression(node.expression) &&
      node.expression.operator === ts.SyntaxKind.ExclamationToken &&
      ts.isIdentifier(node.expression.operand) &&
      node.expression.operand.text === 'canonicalAgentRuntime' &&
      ts.isBlock(node.thenStatement)
    ) {
      const returnStatement = node.thenStatement.statements.find((statement) =>
        ts.isReturnStatement(statement)
      )
      if (returnStatement) returnStatements.push(returnStatement)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(file)

  const returnStatement = returnStatements[0]
  if (!returnStatement) throw new Error('canonical runtime guard return not found')
  return `${stream.slice(0, returnStatement.getFullStart())}${stream.slice(returnStatement.end)}`
}

describe('Chat invariant: deterministic legacy migration ratchet', () => {
  /**
   * Tolerated legacy exceptions only; WS5 removes these sites. Maxima let the inventory shrink
   * without making deletion a test failure, while any new occurrence remains blocked.
   * Audit: docs/agent0826/findings/deterministic-semantic-audit.md
   * Decision: docs/agent0826/decisions/0005-audit-remediation-program.md (D5.1)
   *
   * The canonical Chat route has retired DS-02..06, DS-09..10, DS-12..13, and DS-18 completely.
   * DS-15..17 remain tracked in the audit outside this inventory. DS-19 is deleted and stays gone.
   */
  const legacySiteRatchets = [
    {
      ids: 'DS-01',
      path: 'src/coreengine/intents/parseIntent.ts',
      markers: [
        {
          text: 'function inferIntentFromMessageText(messageText?: string | null): CoreIntent | null {',
          maximum: 1,
        },
        { text: 'export function parseIntent(input: {', maximum: 1 },
      ],
    },
    {
      ids: 'DS-07, DS-08',
      path: 'src/services/chat/ChatUxService.ts',
      markers: [
        {
          text: 'export function buildFastPathReply(message: string): string | null {',
          maximum: 1,
        },
        { text: 'export function applyComposePolicy(input: {', maximum: 1 },
      ],
    },
    {
      ids: 'DS-11',
      path: 'src/services/chat/ChatUxService.ts',
      markers: [{ text: 'export function inferChatIntentClass(input: {', maximum: 1 }],
    },
    {
      ids: 'DS-14',
      path: 'src/services/chat/ContextIntentService.ts',
      markers: [
        { text: 'export class ContextIntentService {', maximum: 1 },
        { text: '  detectIntent(\n', maximum: 1 },
      ],
    },
  ] as const

  it('allows live legacy sites to stay equal or shrink but never grow', async () => {
    const sources = new Map<string, string>()

    for (const site of legacySiteRatchets) {
      let file = sources.get(site.path)
      if (!file) {
        file = await source(site.path)
        sources.set(site.path, file)
      }

      for (const marker of site.markers) {
        assertAtMostOccurrences(
          file,
          marker.text,
          marker.maximum,
          `${site.ids} ${site.path} ${marker.text}`
        )
      }
    }
  })

  it('keeps retired deterministic, direct-search, and canned-response paths out of canonical Chat', async () => {
    const stream = await source('src/routes/chat/stream.ts')
    expect(() => assertRetiredCanonicalChatMarkersAbsent(stream)).not.toThrow()
  })

  it('rejects direct regex classification over the last user message', async () => {
    const stream = await source('src/routes/chat/stream.ts')

    expect(stream).not.toMatch(/\/[^/\n]+\/[dgimsuvy]*\.test\(lastUserMessage\.content\)/)
    expect(stream).not.toMatch(/lastUserMessage\.content\.match\(/)
    expect(stream).not.toMatch(/new RegExp\([^\n]+\)\.test\(lastUserMessage\.content\)/)
  })

  it('requires fail-closed canonical admission before the canonical reply wait', async () => {
    const stream = await source('src/routes/chat/stream.ts')
    expect(canonicalAdmissionViolations(stream)).toEqual([])
  })

  it('proves the canonical admission guard rejects structural and legacy regressions', async () => {
    const stream = await source('src/routes/chat/stream.ts')
    const guardRemoved = stream.replace(
      'if (!canonicalAgentRuntime) {',
      'if (canonicalAgentRuntime) {'
    )
    const returnRemoved = removeCanonicalAdmissionReturn(stream)
    const waitMovedBeforeGuard = stream.replace(
      'if (!canonicalAgentRuntime) {',
      'await waitForCanonicalAgentChatReply({} as never)\n        if (!canonicalAgentRuntime) {'
    )
    const forbiddenMarkerReintroduced = `${stream}\nvoid shouldUseDeterministicCoreEnginePath`

    expect(canonicalAdmissionViolations(guardRemoved)).toContain(
      'expected one fail-closed canonical runtime guard, found 0'
    )
    expect(canonicalAdmissionViolations(returnRemoved)).toContain(
      'fail-closed canonical runtime guard must return'
    )
    expect(canonicalAdmissionViolations(waitMovedBeforeGuard)).toContain(
      'canonical reply wait must occur only after the fail-closed guard'
    )
    expect(() => assertRetiredCanonicalChatMarkersAbsent(forbiddenMarkerReintroduced)).toThrow(
      'retired canonical Chat marker shouldUseDeterministicCoreEnginePath: expected at most 0 occurrence(s), found 1'
    )
  })

  it('keeps deleted duplicate endpoint DS-19 absent', async () => {
    const stream = await source('src/routes/chat/stream.ts')
    expect(stream).not.toContain('/api/chat/completions')
  })
})
