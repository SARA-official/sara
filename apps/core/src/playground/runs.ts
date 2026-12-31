import { createHash, randomUUID } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { setTimeout as pause } from 'node:timers/promises'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { createDbStatementCounterScope } from '../config/db-statement-counter'
import { isDemoRequestChatExecutionEnabled } from '../config/demoRequestChatExecution'
import { getRedisConnection } from '../config/redis'
import { resolveAiEmployeeRunQueueForJob } from '../queues'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../services/DatabaseTenantContext'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import {
  experimentSchema,
  runExperiment,
  type Experiment,
  type ExperimentResult,
  type PlaygroundDbMeasurement,
  type Program,
} from './harness'
import { createPlaygroundModels } from './models'
import { findCollectiveCase, findProductCase, findHoldout2Case, findCurrentFairCase, isCollectiveMode } from './fairCases'
import type { JevTemplate } from './jevRoute'
import { createCollectiveReader } from './runtime'
import { createCrossDomainReader, createProductCaseReader, findCrossDomainFixture } from './crossDomain'
import { productChatFixture, runProductChatReference } from './productChatReference'
import { createPlaygroundTenantReader } from './tenantReader'

const temporaryRetentionSeconds = 86400
const leaseSeconds = 65
const runtimeVersion = '2'
const acquireRun = `
local raw = redis.call('GET', KEYS[2])
if not raw then return {0} end
local run = cjson.decode(raw)
if run.status ~= 'queued' and run.status ~= 'running' then return {0, raw} end
if not redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2], 'NX') then return {0, raw} end
local previous = run.status
run.status = 'running'
local active = cjson.encode(run)
redis.call('SET', KEYS[2], active, 'EX', ARGV[3])
return {1, active, previous}
`
const renewLease = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('EXPIRE', KEYS[1], ARGV[2])
`
const historyMetadata = `
local function historyMember(run)
  return string.format('%016.0f', tonumber(run.createdAt) or 0) .. ':' .. run.id
end
local function historySummary(run)
  local execution = run.input.execution
  if run.result and run.result.effective and type(run.result.effective.execution) == 'string' then
    execution = run.result.effective.execution
  end
  return cjson.encode({
    id = run.id,
    status = run.status,
    createdAt = run.createdAt or cjson.null,
    prompt = run.input.prompt,
    scenario = run.input.scenario,
    execution = execution,
    productChatReference = run.input.productChatReference == true and true or nil
  })
end
`
const storeResult = `
${historyMetadata}
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if redis.call('EXISTS', KEYS[2]) == 0 then
  redis.call('DEL', KEYS[1])
  return 0
end
local run = cjson.decode(ARGV[2])
redis.call('ZADD', KEYS[3], 0, historyMember(run))
redis.call('HSET', KEYS[4], run.id, historySummary(run))
redis.call('SET', KEYS[2], ARGV[2])
redis.call('DEL', KEYS[1])
return 1
`
const indexExistingResult = `
${historyMetadata}
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local run = cjson.decode(raw)
if run.status ~= 'completed' and run.status ~= 'failed' then return 0 end
redis.call('ZADD', KEYS[2], 0, historyMember(run))
redis.call('HSET', KEYS[3], run.id, historySummary(run))
redis.call('PERSIST', KEYS[1])
return 1
`
const deleteResult = `
${historyMetadata}
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local run = cjson.decode(raw)
if run.status ~= 'completed' and run.status ~= 'failed' then return -1 end
redis.call('ZREM', KEYS[2], historyMember(run))
redis.call('HDEL', KEYS[3], run.id)
return redis.call('DEL', KEYS[1])
`

type Run = {
  id: string
  input: Experiment
  status: 'queued' | 'running' | 'completed' | 'failed'
  createdAt?: number
  result?: ExperimentResult
  error?: string
  dbMeasurement?: PlaygroundDbMeasurement
  programAction?: { mode: 'saved' | 'new'; sourceRunId: string; templateVersion: string; program?: Program }
}
type HistoryRun = {
  id: string
  status: 'completed' | 'failed'
  createdAt: number | null
  prompt: string
  scenario: Experiment['scenario']
  execution: Experiment['execution']
  productChatReference?: boolean
}
type Measured = {
  execution: Exclude<ExperimentResult['effective']['execution'], 'chat' | 'collective-read' | null>
  durationMs: number
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const templateVersion = (input: Experiment) => `sha256:${hash(JSON.stringify([input.discovery, input.execution, input.routing, input.verification, input.jevInProgram, input.repair, input.reuse, input.repl, input.outputFormat, input.codeRuntime, input.fairMode]))}`
const parse = <T>(value: string | null): T | undefined =>
  value ? (JSON.parse(value) as T) : undefined

function actorScope(request: FastifyRequest) {
  if (!request.tenantId || !request.user?.id)
    throw new Error('Missing authenticated playground identity')
  return `sara:playground:${runtimeVersion}:${hash(JSON.stringify([request.tenantId, request.user.id]))}`
}

function runKey(scope: string, id: string) {
  return `${scope}:run:${id}`
}

function historyKey(scope: string) {
  return `${scope}:history`
}

function historySummariesKey(scope: string) {
  return `${historyKey(scope)}:summaries`
}

export function decodeHistoryCursor(cursor: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return undefined
  const member = Buffer.from(cursor, 'base64url').toString('utf8')
  return /^\d{16}:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(member) ? member : undefined
}

async function indexRetainedRuns(scope: string) {
  const redis = getRedisConnection()
  const index = historyKey(scope)
  const migrated = `${index}:initialized`
  if (await redis.exists(migrated)) return

  // Recover terminal records that are still available under the previous retention policy.
  // SCAN keeps this single migration for an authenticated actor off the hot Redis command path.
  let cursor = '0'
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${runKey(scope, '*')}`, 'COUNT', 500)
    const pipeline = redis.pipeline()
    for (const key of keys) {
      if (!key.endsWith(':lease'))
        pipeline.eval(indexExistingResult, 3, key, index, historySummariesKey(scope))
    }
    const replies = await pipeline.exec()
    for (const [error] of replies ?? []) if (error) throw error
    cursor = next
  } while (cursor !== '0')
  await redis.set(migrated, '1')
}

export async function listRunHistory(request: FastifyRequest, limit: number, cursor?: string) {
  const scope = actorScope(request)
  const redis = getRedisConnection()
  await indexRetainedRuns(scope)

  const members = await redis.zrevrangebylex(
    historyKey(scope),
    cursor ? `(${cursor}` : '+',
    '-',
    'LIMIT',
    0,
    limit + 1
  )
  const page = members.slice(0, limit)
  const ids = page.map((member) => member.slice(17))
  const summaries = ids.length ? await redis.hmget(historySummariesKey(scope), ...ids) : []
  const runs = summaries.flatMap((raw) => parse<HistoryRun>(raw) ?? [])
  const last = page.at(-1)
  return {
    runs,
    nextCursor: members.length > limit && last ? Buffer.from(last).toString('base64url') : null,
  }
}

export async function deleteRunHistory(request: FastifyRequest, id: string) {
  const scope = actorScope(request)
  const code = await getRedisConnection().eval(
    deleteResult,
    3,
    runKey(scope, id),
    historyKey(scope),
    historySummariesKey(scope)
  )
  if (code === 1) return 'deleted'
  return code === -1 ? 'running' : 'missing'
}

function experimentKey(input: Experiment) {
  return hash(JSON.stringify([input.scenario, input.prompt]))
}

function measurementKey(scope: string, input: Experiment) {
  return `${scope}:fresh-measured:${hash(
    JSON.stringify([
      experimentKey(input),
      input.discovery,
      input.verification,
      input.outputFormat ?? 'json',
      input.jevInProgram,
      input.repair,
      input.repl,
      input.codeRuntime,
    ])
  )}`
}

function programKey(scope: string, input: Experiment) {
  return `${scope}:program:${hash(
    JSON.stringify([
      experimentKey(input),
      input.discovery,
      input.routing,
      input.execution,
      input.jevInProgram,
      input.repl,
      input.outputFormat,
      input.codeRuntime,
    ])
  )}`
}

export async function getRun(request: FastifyRequest, id: string): Promise<Run | undefined> {
  return parse(await getRedisConnection().get(runKey(actorScope(request), id)))
}

export async function createRun(
  request: FastifyRequest,
  input: Experiment
): Promise<Run | undefined> {
  const scope = actorScope(request)
  const redis = getRedisConnection()
  const prior = input.replayOf ? await getRun(request, input.replayOf) : undefined
  if (
    input.replayOf &&
    (!prior?.result ||
      Boolean(input.productChatReference) !== Boolean(prior.input.productChatReference))
  )
    return undefined
  const replay = prior && experimentSchema.safeParse({ ...prior.input, replayOf: prior.id })
  if (replay && !replay.success) return undefined
  const effective = replay?.data ?? input
  if (effective.productChatReference && !productChatFixture(effective)) return undefined
  const run: Run = {
    id: randomUUID(),
    input: effective,
    status: 'queued',
    createdAt: Date.now(),
  }
  await redis.set(runKey(scope, run.id), JSON.stringify(run), 'EX', temporaryRetentionSeconds)
  return run
}

// A recorded mutation disqualifies the source even if it did not produce an entity ID.
export function programReplayAvailable(run: Run): boolean {
  const result = run.result
  if ((run.status !== 'completed' && run.status !== 'failed') || !result?.program ||
      result.effective.codeRuntime !== 'javascript' || result.effects?.length !== 0 ||
      !['code', 'delegate'].includes(result.effective.execution ?? '')) return false
  const ledger = result.evidence.find((item) => item.kind === 'host_ledger')
  if (!ledger) return false
  try {
    const snapshot = JSON.parse(ledger.detail) as { trace?: { kind?: string }[] }
    return Array.isArray(snapshot.trace) && snapshot.trace.every((operation) => operation.kind !== 'mutation')
  } catch { return false }
}

// The source is taken only from the authenticated actor's retained run, never from a request body.
export async function createProgramRun(request: FastifyRequest, id: string, mode: 'saved' | 'new') {
  const prior = await getRun(request, id)
  if (!prior || !programReplayAvailable(prior) || !prior.result?.program) return undefined
  const result = prior.result
  const input: Experiment = {
    ...prior.input, execution: 'code', routing: 'manual', discovery: 'catalog',
    codeRuntime: 'javascript', repair: false, reuse: false, replayOf: prior.id,
  }
  const run: Run = {
    id: randomUUID(), input, status: 'queued', createdAt: Date.now(),
    programAction: { mode, sourceRunId: prior.id, templateVersion: result.programReceipt?.templateVersion ?? templateVersion(prior.input), ...(mode === 'saved' && { program: result.program }) },
  }
  await getRedisConnection().set(runKey(actorScope(request), run.id), JSON.stringify(run), 'EX', temporaryRetentionSeconds)
  return run
}

const chatReferenceIdentity = z.object({
  threadId: z.uuid(),
  userMessageId: z.uuid(),
  turnId: z.uuid(),
})

function missingChatDbMeasurement(reason: string): PlaygroundDbMeasurement {
  return {
    db_wire: null,
    db_total: null,
    db_counter_source: null,
    db_counter_reason: reason,
  }
}

async function measureChatReference(
  request: FastifyRequest,
  result: ExperimentResult
): Promise<PlaygroundDbMeasurement> {
  const receipt = result.evidence.find(({ kind }) => kind === 'canonical_chat_reference')
  const identity = chatReferenceIdentity.safeParse(receipt ? JSON.parse(receipt.detail) : null)
  if (!identity.success || !request.tenantId || !request.user?.id)
    return missingChatDbMeasurement('Canonical Chat did not identify a terminal turn.')
  const { threadId, userMessageId, turnId } = identity.data
  const turn = await getDatabase()
    .selectFrom('chat_turn')
    .select('queue_job_id')
    .where('id', '=', turnId)
    .where('tenant_id', '=', request.tenantId)
    .where('thread_id', '=', threadId)
    .where('user_message_id', '=', userMessageId)
    .where('requested_by_user_id', '=', request.user.id)
    .executeTakeFirst()
  if (!turn?.queue_job_id)
    return missingChatDbMeasurement('The authorized Chat turn has no recorded job ID.')
  if (isDemoRequestChatExecutionEnabled())
    return missingChatDbMeasurement('The Demo request executor does not emit the worker counter.')
  const jobId = turn.queue_job_id
  const queue = await resolveAiEmployeeRunQueueForJob('chat', jobId)
  const prefix = `[ai-employee] job ${jobId} statements wire=`
  // The terminal reply can reach the stream just before the worker appends its summary.
  for (const delay of [0, 250, 750]) {
    if (delay) await pause(delay)
    const { logs } = await queue.getJobLogs(jobId)
    const matches = logs
      .filter((line) => line.startsWith(prefix))
      .map((line) => /^(\d+) total=(\d+)(?: |$)/.exec(line.slice(prefix.length)))
    const match = matches[0]
    if (matches.length === 1 && match) {
      const wire = Number(match[1])
      const total = Number(match[2])
      if (Number.isSafeInteger(wire) && Number.isSafeInteger(total))
        return {
          db_wire: wire,
          db_total: total,
          db_counter_source: 'canonical_chat_worker',
          db_counter_reason: null,
        }
    }
    if (matches.length > 1)
      return missingChatDbMeasurement('The Chat job logged multiple counters for this turn.')
  }
  return missingChatDbMeasurement('No worker counter was recorded for the Chat job.')
}

async function execute(
  request: FastifyRequest,
  run: Run,
  strategyCounter: ReturnType<typeof createDbStatementCounterScope>
): Promise<ExperimentResult> {
  if (run.input.productChatReference) {
    const result = await runProductChatReference(request, run.input, run.id)
    const measurement = await measureChatReference(request, result).catch(() =>
      missingChatDbMeasurement('The Chat worker counter could not be read.')
    )
    return { ...result, measurements: { ...result.measurements, ...measurement } }
  }
  const scope = actorScope(request)
  const redis = getRedisConnection()
  const measuredKey = measurementKey(scope, run.input)
  const previous = run.input.reuse
    ? parse<Program>(await redis.get(programKey(scope, run.input)))
    : undefined
  const recent = run.input.routing === 'measured' ? await redis.lrange(measuredKey, 0, 39) : []
  const observations = recent.map((item) => JSON.parse(item) as Measured)
  const seen = [...new Set(observations.map((item) => item.execution))].map((execution) => {
    const times = observations
      .filter((item) => item.execution === execution)
      .map((item) => item.durationMs)
      .sort((a, b) => a - b)
    const midpoint = Math.floor(times.length / 2)
    const medianMs =
      times.length % 2 ? times[midpoint] : (times[midpoint - 1] + times[midpoint]) / 2
    return { execution, medianMs, samples: times.length }
  })
  const measuredChoice =
    seen.length >= 2 ? [...seen].sort((a, b) => a.medianMs - b.medianMs)[0]?.execution : undefined
  const prior = run.input.replayOf ? await getRun(request, run.input.replayOf) : undefined
  const templates: JevTemplate[] = []
  if (run.input.fairMode === 'jev-route-template' || run.input.tournament?.V === 'jev-route-template') {
    await indexRetainedRuns(scope)
    const members = await redis.zrange(historyKey(scope), 0, -1)
    // Read the actor's complete retained history; deduplicate by source hash.
    for (let offset = 0; offset < members.length; offset += 100) {
      const keys = members.slice(offset, offset + 100).map((member) => runKey(scope, member.slice(17)))
      const stored = keys.length ? await redis.mget(...keys) : []
      for (const raw of stored) {
        const candidate = parse<Run>(raw)
        const fixture = findCurrentFairCase(candidate?.input.fixtureId)
        const result = candidate?.result
        if (!fixture || candidate?.input.prompt !== fixture.prompt || candidate.input.fairMode !== 'javascript' ||
            result?.status !== 'completed' || result.verification !== 'pass' ||
            result.effective.codeRuntime !== 'javascript' || !result.program || !result.programReceipt ||
            result.program.prepare || result.program.question || !candidate || !programReplayAvailable(candidate)) continue
        const receipt = result.programReceipt
        if (hash(result.program.code) !== receipt.source_sha256 || templates.some((t) => t.source_sha256 === receipt.source_sha256)) continue
        templates.push({ source_sha256: receipt.source_sha256, name: fixture.label[0],
          description: fixture.prompt.split(/(?<=[.!?])\s/)[0], fixtureId: fixture.id, program: result.program })
      }
    }
  }
  const result = await runExperiment(run.input, createPlaygroundModels(request), {
    tenantReader:
      run.input.scenario === 'tenant' ? createPlaygroundTenantReader(request) : undefined,
    crossDomainReader:
      run.input.scenario === 'tenant' &&
      run.input.execution !== 'chat' &&
      findCrossDomainFixture(run.input.fixtureId, run.input.prompt)
        ? createCrossDomainReader(request)
        : undefined,
    productCaseReader:
      run.input.scenario === 'tenant' && (findProductCase(run.input.fixtureId, run.input.prompt) || (findHoldout2Case(run.input.fixtureId, run.input.prompt)?.id.startsWith('h2-product-')))
        ? createProductCaseReader(request)
        : undefined,
    collectiveReader:
      run.input.scenario === 'tenant' && isCollectiveMode(run.input.fairMode) &&
      findCollectiveCase(run.input.fixtureId, run.input.prompt)
        ? createCollectiveReader(request)
        : undefined,
    jevTemplates: templates,
    previousProgram: previous,
    replayProgram: run.programAction?.program,
    readOnlyProgramRun: Boolean(run.programAction),
    measuredChoice,
    observedRoutes: seen,
    priorResult: prior?.result,
    buildCommit: getRuntimeBuildMetadata().build_commit,
    strategyCounter,
  })

  const receipt = (program: Program) => ({
    source_sha256: hash(program.prepare || program.question
      ? JSON.stringify([program.prepare ?? null, program.code, program.question ?? null])
      : program.code),
    template: run.input.templateName ?? run.input.fairMode ?? 'custom',
    templateVersion: run.programAction?.templateVersion ?? templateVersion(run.input),
    prompt: run.input.prompt,
    build: getRuntimeBuildMetadata().build_commit ?? null,
  })
  const programReceipt = result.program && result.effective.codeRuntime === 'javascript'
    ? receipt(result.program) : undefined
  const programReceipts = result.programs?.map(receipt)
  let tournamentReceipt
  if (run.input.tournament) {
    type Phase = 'before' | 'during' | 'after'
    type PhaseEvent = {
      phase?: Phase
      choice?: string
      durationMs: number
      verdict?: { outcome?: string }
      error?: string
      fallback?: string
    }
    const routing = result.evidence.filter(({ kind }) => kind === 'jev_route')
      .map(({ detail }) => JSON.parse(detail) as PhaseEvent)
    const judgments = result.evidence.filter(({ kind }) => kind === 'jev_phase')
      .map(({ detail }) => JSON.parse(detail) as PhaseEvent)
    const summarize = (events: PhaseEvent[], enabled: boolean) => ({
      decision: events.length ? events.map(({ choice, verdict, error, fallback }) =>
        error ? 'error' : fallback ? 'fallback' : choice ?? verdict?.outcome ?? 'unknown').join(',')
        : enabled ? 'skipped' : null,
      durationMs: events.length ? events.reduce((sum, event) => sum + event.durationMs, 0) : null,
      events,
    })
    const { V, W, N } = run.input.tournament
    const raw = 'tournament' in result && typeof result.tournament === 'object' ? result.tournament : undefined
    tournamentReceipt = {
      ...raw,
      A: run.input.fairMode,
      V, W, N,
      buildCommit: getRuntimeBuildMetadata().build_commit,
      javascriptRuntime: result.effective.codeRuntime === 'javascript'
        ? run.input.fairMode === 'javascript-sdk' ? 'javascript-sdk' : 'javascript'
        : null,
      phases: {
        before: summarize(routing, V !== 'none'),
        during: summarize(judgments.filter(({ phase }) => phase === 'during'), W !== 'none'),
        after: summarize(judgments.filter(({ phase }) => phase === 'after'), N !== 'none'),
      },
    }
  }
  return { ...result, ...(programReceipt && { programReceipt }), ...(programReceipts && { programReceipts }),
    ...(tournamentReceipt && { tournament: tournamentReceipt }),
    durationMs: run.createdAt ? Date.now() - run.createdAt : result.durationMs }

}

async function recordVerifiedRun(request: FastifyRequest, run: Run, result: ExperimentResult) {
  if (
    run.input.fairMode ||
    result.status !== 'completed' ||
    result.verification !== 'pass' ||
    !result.effective.execution ||
    result.effective.execution === 'chat' ||
    result.effective.execution === 'collective-read'
  )
    return
  const scope = actorScope(request)
  const redis = getRedisConnection()
  const measuredKey = measurementKey(scope, run.input)
  const freshComparison =
    !run.input.replayOf &&
    (run.input.routing === 'main' || run.input.routing === 'manual') &&
    result.effective.verification === run.input.verification &&
    (result.measurements.modelCalls ?? 0) > 0 &&
    !result.trace.some((line) => line.startsWith('Reused previously verified code'))
  if (freshComparison) {
    const observed: Measured = {
      execution: result.effective.execution,
      durationMs: result.durationMs,
    }
    await redis
      .multi()
      .lpush(measuredKey, JSON.stringify(observed))
      .ltrim(measuredKey, 0, 39)
      .expire(measuredKey, temporaryRetentionSeconds)
      .exec()
  }
  if (
    result.program &&
    result.effects?.length === 0 &&
    (result.effective.execution === 'code' || result.effective.execution === 'delegate')
  ) {
    await redis.set(
      programKey(scope, run.input),
      JSON.stringify(result.program),
      'EX',
      temporaryRetentionSeconds
    )
  }
}

/** A caller can resume an interrupted run after its short lease expires. */
export async function startRun(request: FastifyRequest, run: Run, detached: boolean) {
  if (run.status === 'completed' || run.status === 'failed') return run
  const scope = actorScope(request)
  const key = runKey(scope, run.id)
  const redis = getRedisConnection()
  const leaseKey = `${key}:lease`
  const token = randomUUID()
  const tenantContext = getDatabaseTenantContext()
  if (!tenantContext?.tenantId || !tenantContext.userId)
    throw new Error('Missing authenticated database scope')

  const [acquired, raw, previousStatus] = (await redis.eval(
    acquireRun,
    2,
    leaseKey,
    key,
    token,
    leaseSeconds,
    temporaryRetentionSeconds
  )) as [number, string?, string?]
  const active = raw ? parse<Run>(raw) : undefined
  if (!acquired || !active) return active

  const work = async (): Promise<Run | undefined> => {
    const heartbeat = setInterval(() => {
      void redis.eval(renewLease, 1, leaseKey, token, leaseSeconds).catch(() => undefined)
    }, 15000)
    heartbeat.unref()
    const strategyCounter = createDbStatementCounterScope('playground_strategy')
    let finished: Run
    try {
      if (active.input.productChatReference && previousStatus !== 'queued') {
        // The old process may have committed a Chat turn before losing this lease.
        finished = {
          ...active,
          status: 'failed',
          dbMeasurement: missingChatDbMeasurement('The Chat reference was interrupted.'),
          error:
            'The regular Chat reference was interrupted. Inspect Chat before starting another run.',
        }
      } else {
        const result = await runWithDatabaseTenantContext(tenantContext, () =>
          execute(request, active, strategyCounter)
        )
        finished = { ...active, status: result.status, result }
      }
    } catch (error) {
      const { wire, total } = strategyCounter.snapshot()
      request.log.warn(
        { error: error instanceof Error ? error.name : 'unknown', runId: active.id },
        'Playground run failed'
      )
      finished = {
        ...active,
        status: 'failed',
        dbMeasurement: active.input.productChatReference
          ? missingChatDbMeasurement('The Chat reference did not return a terminal turn.')
          : {
              db_wire: wire,
              db_total: total,
              db_counter_source: 'playground_strategy',
              db_counter_reason: null,
            },
        error: active.input.productChatReference
          ? 'The regular Chat reference could not start in this authenticated workspace.'
          : 'The isolated run could not finish. Try again from the comparison cell.',
      }
    } finally {
      clearInterval(heartbeat)
    }
    const stored = await redis.eval(
      storeResult,
      4,
      leaseKey,
      key,
      historyKey(scope),
      historySummariesKey(scope),
      token,
      JSON.stringify(finished)
    )
    if (stored !== 1) return getRun(request, run.id)
    if (finished.result) {
      await recordVerifiedRun(request, active, finished.result).catch(() =>
        request.log.warn({ runId: active.id }, 'Playground observation persistence failed')
      )
    }
    return finished
  }

  if (!detached) return work()
  setImmediate(() => {
    void work().catch(() =>
      request.log.warn({ runId: active.id }, 'Playground result persistence failed')
    )
  })
  return active
}
