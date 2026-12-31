import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../config/env', () => ({ env: {} }))
vi.mock('../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { canonicalJson } from '../toolbroker/capabilities/CapabilityGraphContracts'
import { renderChatMemoryForModel, renderResponseInstructionsForModel } from '../ai-employees/canonical/sources/chat/chatMemoryModelView'
function sourceFunction(file: string, name: string) {
  const text = readFileSync(new URL(file, import.meta.url), 'utf8'),
    ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name)
  if (!node) throw Error('Missing production function ' + name)
  return node.getText(ast).replace(/^export /, '')
}
function compileFunctions(sources: string[], names: string[], ports: Record<string, unknown>) {
  const js = ts.transpileModule(sources.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  return new Function(...Object.keys(ports), js + ';return {' + names.join(',') + '}')(
    ...Object.values(ports)
  )
}
const envelopeFile = '../ai-employees/canonical/runtime/serverEnvelopeNeutralization.ts'
const { finalizeServerEnvelopeProjection } = compileFunctions(
  ['neutralizeServerEnvelopes', 'finalizeServerEnvelopeProjection'].map((n) =>
    sourceFunction(envelopeFile, n)
  ),
  ['finalizeServerEnvelopeProjection'],
  {
    SERVER_ENVELOPE_POLICY_REVISION: 3,
    sourceFingerprints: new WeakMap(),
    anonymousSourceCounts: new WeakMap(),
    fingerprint: (v: string) => createHash('sha256').update(v).digest('hex'),
  }
)
const { projectChatTurnModelMessages } = compileFunctions(
  [
    sourceFunction(
      '../ai-employees/canonical/runtime/loopPromptCompaction.ts',
      'projectChatTurnModelMessages'
    ),
  ],
  ['projectChatTurnModelMessages'],
  {
    structuredRecord: (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null),
    finalizeServerEnvelopeProjection,
    projectBudgetWireMessages: (_state: unknown, messages: unknown[]) => messages,
    renderChatMemoryForModel,
    renderResponseInstructionsForModel,
    SARA_RESPONSE_LANGUAGE_RULE: 'fixture-language-marker',
  }
)

describe('chat memory projection', () => {
  it('projects the latest snapshot and delta without replaying a superseded revision', () => {
    const stored = (revision: number, mode: string, value: string) => ({
      role: 'user',
      content: JSON.stringify({
        type: 'current_memory_context', format: 'compact_memory_v1', packing_revision: revision, mode,
        source: { tenant_id: 'tenant', actor_user_id: 'owner', thread_id: 'thread', source_message_id: value },
        items: [{ ref: value, part: 'rules', line: `rule | user | ${value}` }],
      }) + '\n{}',
    })
    const old = stored(3, 'snapshot', 'Superseded metadata')
    const baseline = stored(4, 'snapshot', 'Current baseline')
    const delta = stored(4, 'delta', 'New information')
    const state = {
      sourceType: 'chat', run: { id: 'run' }, context: { chat_source_message_id: 'New information' },
      messages: [old, baseline, delta],
      messageCompactionMetadata: new WeakMap([old, baseline, delta].map((message, index) => [message, {
        provenance: 'runtime_context', source_identity: `memory_context:${index}:message`,
      }])),
    }
    const result = projectChatTurnModelMessages(state, new Map()).map((message: { content: string }) => message.content)
    expect(result).toHaveLength(2)
    expect(result[0]).toContain('Current baseline')
    expect(result[1]).toContain('New information')
    expect(result.join('\n')).not.toMatch(/Superseded metadata|packing_revision/)
  })
})

const providerFile = '../ai-runtime/gateway/ProviderClientDispatcher.ts'
const { serializeCanonicalProviderRequest } = compileFunctions(
  [
    'freezeWireMessage',
    'restoreWireMessage',
    'sameWireValue',
    'serializeCanonicalProviderRequest',
  ].map((n) => sourceFunction(providerFile, n)),
  ['serializeCanonicalProviderRequest'],
  {
    createHash,
    randomUUID: () => {
      throw Error('No fixture images')
    },
    ProviderCallError: Error,
  }
)
const loop = readFileSync(
  new URL('../ai-employees/canonical/runtime/loop.ts', import.meta.url),
  'utf8'
)
const hashText = (v: string) => createHash('sha256').update(v).digest('hex')
const extract = (start: string, end: string) => {
  const a = loop.indexOf(start),
    b = loop.indexOf(end, a)
  expect(a).toBeGreaterThan(0)
  expect(b).toBeGreaterThan(a)
  return loop.slice(a, b)
}
async function fixture(mode: string, deferred: boolean) {
  const finalWake = '[PROACTIVE WAKE-UP: SYSTEM GENERATED]\nExact current source fact'
  const oldContext = {
    role: 'user',
    content:
      '[SERVER TURN CONTEXT; not a human message; writer=canonical_chat_runtime; kind=discovery;]\nOld discovery',
  }
  const wake = { role: 'system', content: deferred ? 'Temporarily withheld' : finalWake }
  const metadata = [
    {
      provenance: 'runtime_context',
      source_origin: 'runtime_transcript',
      source_identity: 'chat_turn_context:old',
      source_run_ref: 'agent_session_run:old-run',
    },
    {
      provenance: 'runtime_instruction',
      source_origin: 'persisted_chat_message',
      source_identity: 'chat_message:wake',
    },
  ]
  const context = {
    messages: [],
    chat_source_message_id: 'wake',
    sent_transcript_source_resolution_boundary: false,
  }
  const state: any = {
    sourceType: 'chat',
    run: { id: 'new-run' },
    session: { compaction_generation: 0 },
    context,
    messages: [oldContext, wake],
    messageCompactionMetadata: new Map([
      [oldContext, metadata[0]],
      [wake, metadata[1]],
    ]),
  }
  const finalMessages = [oldContext, { ...wake, content: finalWake }]
  const hashes = finalMessages.map((m, i) =>
    hashText(canonicalJson(JSON.parse(JSON.stringify([m, metadata[i]]))))
  )
  const native = finalMessages.map((m) => ({ role: m.role, content: m.content }))
  const wire = native.map((m) => ({ segments: [JSON.stringify(m)], images: [] }))
  const storedWire = {
    messages_json: wire,
    owner_prefix: '',
    chat_code_policy_revision: 'policy',
    read_coverage_revision: 'coverage',
    model: 'model',
    protocol: 'openai_chat_completions',
  }
  const chatWire = {
    messagesJson: mode === 'warm' ? wire : [],
    images: [],
    toolsJson: '[]',
    model: 'model',
    protocol: 'openai_chat_completions',
  }
  const args = {
    state,
    context,
    db: {},
    sourceAdapter: {
      getRuntimeInstructionProjector: () => async () => new Map([['chat_message:wake', finalWake]]),
    },
    normalizedInput: { tenantId: 'tenant', requestedByUserId: 'owner' },
    sourceRuntime: { sourceEntityId: 'thread' },
    revalidateTranscriptSources: async () => {},
    refreshDurableReadHandles: () => {},
    hashText,
    canonicalJson,
    acceptedModelProjection: mode === 'cold' ? null : { source_hashes: hashes, messages: native },
    deferredBootstrapWire: mode === 'deferred-warm',
    priorSentTranscript: { actor_user_id: 'owner', thread_id: 'thread' },
    chatWire,
    wireRow: { generation: 0 },
    replayAuthorizationBoundary: false,
    historyTapeBoundary: false,
    ownTextBoundary: false,
    codePolicyBoundary: false,
    storedWire,
    ownerPrefix: '',
    chatCodePolicyRevision: 'policy',
    READ_COVERAGE_INSTRUCTION_REVISION: 'coverage',
    resolvedRuntimeProfile: {
      capability: { nativeModel: 'model', protocol: 'openai_chat_completions' },
      profile: { model: 'model' },
    },
    providerWireModel: 'model',
    CHAT_REPLY_CITATION_CONTRACT: 'citations',
    projectChatTurnModelMessages,
    durableReadHandles: new Map(),
    chatStablePrefix: 'system',
  }
  const body =
    extract(
      '  const revalidateCurrentTranscriptSources = async () => {',
      '  const stagedSessionWakeCauseApplications'
    ) +
    extract('  const prepareChatModelMessages = ():', '  const chatModelMessages = ()') +
    (deferred ? 'await revalidateCurrentTranscriptSources();' : '') +
    'return prepareChatModelMessages();'
  const js = ts.transpileModule(`async function execute(){${body}}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  const result = await new Function(...Object.keys(args), js + ';return execute()')(
    ...Object.values(args)
  )
  const serialized = serializeCanonicalProviderRequest({
    model: 'model',
    wire: chatWire,
    providerRequest: {
      provider: 'openai',
      protocol: 'openai_chat_completions',
      request: {
        model: 'model',
        messages: result.projected.map((m: any) => ({ role: m.role, content: m.content })),
        tools: [],
      },
    },
  } as never)
  return {
    hash: hashText(serialized.requestBody),
    body: serialized.requestBody,
    reusesAcceptedPrefix: result.reusesAcceptedPrefix,
    sourceBoundary: context.sent_transcript_source_resolution_boundary,
  }
}
describe('P5 native input review: production closures and serializer', () => {
  it.each(['cold', 'warm', 'deferred-warm'])(
    'measures %s with actual boundary flag',
    async (mode) => {
      const baseline = await fixture(mode, false),
        restored = await fixture(mode, true)
      console.info(
        'P5_NATIVE_REVIEW',
        JSON.stringify({ mode, sameHash: baseline.hash === restored.hash, baseline, restored })
      )
      expect(restored.sourceBoundary).toBe(true)
      expect(baseline.sourceBoundary).toBe(false)
      if (mode !== 'cold') expect(baseline.reusesAcceptedPrefix).toBe(true)
      expect(restored.hash === baseline.hash).toBe(mode !== 'deferred-warm')
    }
  )
})

it('keeps admitted B outside the lean/social deferred-bootstrap wire path', () => {
  const code = extract('  const initialContextInput = {', '  let context: any = await')
  const input = new Function(
    'normalizedInput',
    'sourceRuntime',
    'proactiveBinding',
    code + ';return initialContextInput'
  )({}, { sourceType: 'chat' }, { settings: {} })
  expect(input.evaluateChatFeedback).toBe(false)
  expect(input.allowLeanFinalizationOnly).toBe(false)
  const contextSource = readFileSync(
    new URL('../ai-employees/canonical/sources/chat/context.ts', import.meta.url),
    'utf8'
  )
  const ast = ts.createSourceFile('context.ts', contextSource, ts.ScriptTarget.Latest, true)
  let feedbackCondition: ts.Expression | undefined
  const visit = (node: ts.Node) => {
    if (
      ts.isIfStatement(node) &&
      node.expression.getText(ast).startsWith('!proactiveSnapshot && input.evaluateChatFeedback')
    )
      feedbackCondition = node.expression
    ts.forEachChild(node, visit)
  }
  visit(ast)
  expect(feedbackCondition).toBeDefined()
  const allowed = new Function(
    'proactiveSnapshot',
    'input',
    'agentId',
    'return ' + feedbackCondition!.getText(ast)
  )(
    {},
    {
      evaluateChatFeedback: true,
      chatTurnId: 'turn',
      chatSourceMessageId: 'message',
      agentSessionId: 'session',
    },
    'agent'
  )
  expect(allowed).toBe(false)
  const boundary = extract('  let deferredBootstrapWire = Boolean(', '  let historyTapeBoundary')
  const deferred = new Function(
    'replayAuthorizationBoundary',
    'priorSentTranscript',
    'context',
    boundary + ';return deferredBootstrapWire'
  )(true, null, {
    chat_lean_reply: undefined,
    chat_social_reply: undefined,
    sent_transcript_source_resolution_boundary: false,
  })
  expect(deferred).toBe(false)
})

// Run the actual replay-origin gates without importing the context loader's environment graph.
const contextFile = '../ai-employees/canonical/sources/chat/context.ts'
const summaryFile = '../ai-employees/canonical/runtime/readWorkingSummary.ts'
const summaryText = readFileSync(new URL(summaryFile, import.meta.url), 'utf8')
const summaryAst = ts.createSourceFile(summaryFile, summaryText, ts.ScriptTarget.Latest, true)
const hashDeclaration = summaryAst.statements.find(
  (node) =>
    ts.isVariableStatement(node) &&
    node.declarationList.declarations.some(
      (declaration) => declaration.name.getText(summaryAst) === 'readSummaryHash'
    )
)
if (!hashDeclaration) throw Error('Missing production readSummaryHash declaration')
const { readSummaryHash } = compileFunctions(
  [
    sourceFunction(summaryFile, 'canonical'),
    sourceFunction(summaryFile, 'recordReadSummaryTiming'),
    hashDeclaration.getText(summaryAst).replace(/^export /, ''),
  ],
  ['readSummaryHash'],
  { createHash }
)
const { renderUnavailableChatControl } = compileFunctions(
  [
    sourceFunction(
      '../ai-employees/canonical/sources/chat/compaction.ts',
      'renderUnavailableChatControl'
    ),
  ],
  ['renderUnavailableChatControl'],
  {}
)
const { chatMessageReplayFingerprint } = compileFunctions(
  [
    sourceFunction(
      '../ai-employees/canonical/runtime/loopToolSupport.ts',
      'chatMessageReplayFingerprint'
    ),
  ],
  ['chatMessageReplayFingerprint'],
  { createHash }
)
const { resolveCompactionReplayOrigins, isAuthorizedChatSentTranscript } = compileFunctions(
  [
    'buildCompactionReplayCorrections',
    'revalidatedCompactionReplayControls',
    'resolveCompactionReplayOrigins',
    'isChatMessageContextEnabled',
    'disabledAssistantRunIds',
    'isAuthorizedChatSentTranscript',
  ].map((name) => sourceFunction(contextFile, name)),
  ['resolveCompactionReplayOrigins', 'isAuthorizedChatSentTranscript'],
  {
    readSummaryHash,
    renderUnavailableChatControl,
    chatMessageReplayFingerprint,
    // This fixture contains only plain runtime instructions; there are no tool-read leaves.
    readSummaryLeaves: () => [],
  }
)

const replayFixture = () => ({
  messages: [
    { role: 'system', content: 'SECRET durable persisted wake body' },
    { role: 'user', content: 'SECRET durable runtime wake body' },
  ],
  message_metadata: [
    {
      provenance: 'runtime_instruction',
      source_origin: 'persisted_chat_message',
      source_identity: 'chat_message:wake-message',
    },
    {
      provenance: 'runtime_instruction',
      source_origin: 'runtime_transcript',
      source_identity: 'session_wake_cause:wake-cause',
    },
  ],
})
const originInput = (identities: string[]) => ({
  toolSessionIds: new Set(),
  steps: [],
  proofs: [],
  summary: { id: 'summary', content: 'summary' },
  feedbackControls: new Set(),
  memoryAuthorized: true,
  runtimeInstructions: new Set(identities),
})

describe('9.15 deferred replay origins through actual context gates', () => {
  it('keeps both exact wake identities, roles and instruction provenance on the withheld clone', () => {
    const original = replayFixture(),
      originalBytes = JSON.stringify(original)
    const clone = {
      ...original,
      messages: original.messages.map((message) => ({
        ...message,
        content: 'Source details withheld during preparation',
      })),
    }
    const identities = original.message_metadata.map((source) => source.source_identity)
    const resolved = resolveCompactionReplayOrigins(clone, originInput(identities))
    expect(resolved.messages).toEqual(clone.messages)
    expect(resolved.message_metadata).toEqual(original.message_metadata)
    expect(resolved.messages.map((message: { role: string }) => message.role)).toEqual([
      'system',
      'user',
    ])
    expect(resolved.source_resolution_boundary).toBe(false)
    expect(resolved.source_resolution_omitted_count).toBe(0)
    expect(JSON.stringify(resolved)).not.toContain('SECRET')
    expect(JSON.stringify(original)).toBe(originalBytes)
  })

  it('withholds denied and forged identities without preserving their instruction body', () => {
    const original = replayFixture(),
      originalBytes = JSON.stringify(original)
    for (const identities of [[], ['chat_message:forged', 'session_wake_cause:forged']]) {
      const denied = resolveCompactionReplayOrigins(original, originInput(identities))
      expect(denied.source_resolution_boundary).toBe(true)
      expect(denied.source_resolution_omitted_count).toBe(2)
      expect(JSON.stringify(denied)).not.toContain('SECRET')
      expect(denied.message_metadata).toEqual(
        original.message_metadata.map(() =>
          expect.objectContaining({
            provenance: 'runtime_diagnostic',
            source_origin: 'runtime_transcript',
            source_identity: expect.stringMatching(/^unavailable_control:/),
          })
        )
      )
      expect(
        denied.messages.every(
          (message: { content: string }) =>
            JSON.parse(message.content).instruction_authority === false
        )
      ).toBe(true)
    }
    const forgedCarrier = {
      ...original,
      message_metadata: original.message_metadata.map((source) => ({
        ...source,
        source_identity: source.source_identity + '-forged',
      })),
    }
    const denied = resolveCompactionReplayOrigins(
      forgedCarrier,
      originInput(original.message_metadata.map((source) => source.source_identity))
    )
    expect(denied.source_resolution_omitted_count).toBe(2)
    expect(JSON.stringify(denied)).not.toContain('SECRET')
    expect(JSON.stringify(original)).toBe(originalBytes)
  })

  it('authorizes covered fingerprints only from the original enabled inventory, preserving actor denial', () => {
    const original = {
      id: 'wake-message',
      role: 'system',
      content: 'SECRET durable persisted wake body',
      ai_context_enabled: true,
    }
    const withheld = { role: original.role, content: 'Source details withheld during preparation' }
    const stored = {
      schema: 'sara.chat-sent-transcript.v1',
      thread_id: 'thread',
      actor_user_id: 'owner',
      system_prompt: 'system',
      owner_prefix: '',
      tools: [],
      covered_step_ids: [],
      covered_messages: [{ id: original.id, fingerprint: chatMessageReplayFingerprint(original) }],
      run_ids: ['prior-run'],
      compaction_generation: 0,
      messages: [withheld],
      message_metadata: [replayFixture().message_metadata[0]],
    }
    const input = {
      stored,
      threadId: 'thread',
      actorUserId: 'owner',
      generation: 0,
      messages: [original],
      runIds: new Set(['prior-run']),
      stepIds: new Set(),
    }
    expect(isAuthorizedChatSentTranscript(input)).toBe(true)
    expect(
      isAuthorizedChatSentTranscript({
        ...input,
        messages: [{ ...original, content: withheld.content }],
      })
    ).toBe(false)
    expect(
      isAuthorizedChatSentTranscript({
        ...input,
        messages: [{ ...original, ai_context_enabled: false }],
      })
    ).toBe(false)
    expect(isAuthorizedChatSentTranscript({ ...input, actorUserId: 'foreign-owner' })).toBe(false)
    expect(original.content).toBe('SECRET durable persisted wake body')
    expect(JSON.stringify(stored.messages)).not.toContain('SECRET')
  })
})
