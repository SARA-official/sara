import { randomUUID } from 'crypto'
import { getDatabase, type Database } from '../config/database'
import type { Kysely } from 'kysely'
import { emailGateScopeService, type EmailGateScopeSettings } from './EmailGateScopeService'
import { emailGateLaneAService } from './EmailGateLaneAService'
import { emailGateLaneBService, isSemanticFailureStatus } from './EmailGateLaneBService'
import { emailGateLaneCService } from './EmailGateLaneCService'
import { emailGateLaneDService } from './EmailGateLaneDService'
import { executeEmailSpamScan } from '../heartbeat/executors/emailSpamExecutor'

const USER_SETTINGS_KEY = 'email_gate_scope_run_state'

export type EmailGateRunMode = 'lane_a' | 'lane_b' | 'lane_c' | 'lane_d' | 'all'
export type EmailGateLane = Exclude<EmailGateRunMode, 'all'>
export type EmailGateRunStatus = 'idle' | 'running' | 'done' | 'error'
export type EmailGateLaneRunStatus = 'idle' | 'waiting' | 'running' | 'done' | 'error' | 'not_ready'

export interface EmailGateLaneRunState {
  status: EmailGateLaneRunStatus
  progress: number
  current_step: string | null
  started_at: string | null
  finished_at: string | null
  duration_ms: number
  config_hash: string | null
  totals: Record<string, number>
  message: string | null
}

export interface EmailGateRunState {
  run_id: string | null
  mode: EmailGateRunMode | null
  status: EmailGateRunStatus
  overall_progress: number
  started_at: string | null
  finished_at: string | null
  duration_ms: number
  current_lane: EmailGateLane | null
  current_step: string | null
  scope: EmailGateScopeSettings | null
  lane_a: EmailGateLaneRunState
  lane_b: EmailGateLaneRunState
  lane_c: EmailGateLaneRunState
  lane_d: EmailGateLaneRunState
  message: string | null
}

function makeEmptyLaneState(): EmailGateLaneRunState {
  return {
    status: 'idle',
    progress: 0,
    current_step: null,
    started_at: null,
    finished_at: null,
    duration_ms: 0,
    config_hash: null,
    totals: {},
    message: null,
  }
}

function makeEmptyRunState(): EmailGateRunState {
  return {
    run_id: null,
    mode: null,
    status: 'idle',
    overall_progress: 0,
    started_at: null,
    finished_at: null,
    duration_ms: 0,
    current_lane: null,
    current_step: null,
    scope: null,
    lane_a: makeEmptyLaneState(),
    lane_b: makeEmptyLaneState(),
    lane_c: makeEmptyLaneState(),
    lane_d: makeEmptyLaneState(),
    message: null,
  }
}

function nowIso() {
  return new Date().toISOString()
}

export class EmailGateRunService {
  private readonly db: Kysely<Database>
  private readonly activeStates = new Map<string, EmailGateRunState>()
  private readonly activeRuns = new Set<string>()

  constructor(db: Kysely<Database> = getDatabase()) {
    this.db = db
  }

  private getKey(tenantId: string, userId: string) {
    return `${tenantId}:${userId}`
  }

  private async saveSnapshot(tenantId: string, userId: string, state: EmailGateRunState) {
    const existing = await this.db
      .selectFrom('user_settings')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()

    if (existing) {
      await this.db
        .updateTable('user_settings')
        .set({ value: state as any, updated_at: new Date() })
        .where('id', '=', existing.id)
        .execute()
      return
    }

    await this.db
      .insertInto('user_settings')
      .values({
        tenant_id: tenantId,
        user_id: userId,
        key: USER_SETTINGS_KEY,
        value: state as any,
      })
      .execute()
  }

  async getState(input: { tenantId: string; userId: string }): Promise<EmailGateRunState> {
    const key = this.getKey(input.tenantId, input.userId)
    const active = this.activeStates.get(key)
    if (active) {
      return active
    }
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', USER_SETTINGS_KEY)
      .executeTakeFirst()
    return row?.value
      ? ({ ...makeEmptyRunState(), ...(row.value as any) } as EmailGateRunState)
      : makeEmptyRunState()
  }

  private setState(input: { tenantId: string; userId: string; state: EmailGateRunState }) {
    this.activeStates.set(this.getKey(input.tenantId, input.userId), input.state)
  }

  private async updateState(
    input: { tenantId: string; userId: string },
    updater: (state: EmailGateRunState) => void,
    persist = false
  ) {
    const key = this.getKey(input.tenantId, input.userId)
    const state = this.activeStates.get(key) || (await this.getState(input))
    updater(state)
    if (state.started_at) {
      state.duration_ms = Date.now() - new Date(state.started_at).getTime()
    }
    state.overall_progress = this.computeOverallProgress(state)
    this.activeStates.set(key, state)
    if (persist) {
      await this.saveSnapshot(input.tenantId, input.userId, state)
    }
    return state
  }

  private laneOrder(mode: EmailGateRunMode): readonly EmailGateLane[] {
    if (mode === 'lane_a') return ['lane_a']
    if (mode === 'lane_b') return ['lane_b']
    if (mode === 'lane_c') return ['lane_c']
    if (mode === 'lane_d') return ['lane_d']
    return ['lane_a', 'lane_b', 'lane_c']
  }

  private computeOverallProgress(state: EmailGateRunState) {
    const lanes = this.laneOrder(state.mode || 'all')
    const total = lanes.reduce((sum, lane) => sum + (state[lane].progress || 0), 0)
    return Math.round(total / lanes.length)
  }

  private laneLabel(lane: EmailGateLane) {
    return lane === 'lane_a'
      ? 'Lane A'
      : lane === 'lane_b'
        ? 'Lane B'
        : lane === 'lane_c'
          ? 'Lane C'
          : 'Lane D'
  }

  private async initRun(input: {
    tenantId: string
    userId: string
    mode: EmailGateRunMode
    scope: EmailGateScopeSettings
  }) {
    const lanes = this.laneOrder(input.mode)
    const state = makeEmptyRunState()
    state.run_id = randomUUID()
    state.mode = input.mode
    state.status = 'running'
    state.started_at = nowIso()
    state.scope = input.scope
    state.current_lane = lanes[0]
    state.current_step = 'initializing'
    state.message = `Starting ${input.mode === 'all' ? 'full Lane A→B→C run' : this.laneLabel(lanes[0])}...`
    for (const lane of ['lane_a', 'lane_b', 'lane_c', 'lane_d'] as const) {
      state[lane] = makeEmptyLaneState()
      state[lane].status = lanes.includes(lane)
        ? lane === lanes[0]
          ? 'running'
          : 'waiting'
        : 'idle'
    }
    this.setState({ tenantId: input.tenantId, userId: input.userId, state })
    await this.saveSnapshot(input.tenantId, input.userId, state)
    return state
  }

  async startRun(input: {
    tenantId: string
    userId: string
    mode: EmailGateRunMode
  }): Promise<EmailGateRunState> {
    const key = this.getKey(input.tenantId, input.userId)
    if (this.activeRuns.has(key)) {
      return this.getState(input)
    }

    const scope = await emailGateScopeService.getScope(input)
    const state = await this.initRun({ ...input, scope })
    this.activeRuns.add(key)

    void this.executeRun({ ...input, scope }).catch(async (error: any) => {
      await this.updateState(
        input,
        (current) => {
          current.status = 'error'
          current.finished_at = nowIso()
          current.message = error?.message || 'Run failed'
          if (current.current_lane) {
            current[current.current_lane].status = 'error'
            current[current.current_lane].message = error?.message || 'Run failed'
            current[current.current_lane].finished_at = current.finished_at
            if (current[current.current_lane].started_at) {
              current[current.current_lane].duration_ms =
                Date.now() - new Date(current[current.current_lane].started_at as string).getTime()
            }
          }
        },
        true
      )
      this.activeRuns.delete(key)
    })

    return state
  }

  private async setLaneRunning(
    input: { tenantId: string; userId: string },
    lane: EmailGateLane,
    configHash: string | null,
    matched = 0
  ) {
    await this.updateState(input, (state) => {
      state.current_lane = lane
      state.current_step = null
      state.message = `${this.laneLabel(lane)} running`
      state[lane].status = 'running'
      state[lane].started_at = nowIso()
      state[lane].config_hash = configHash
      state[lane].totals = { matched }
      state[lane].progress = 0
      state[lane].current_step = 'initializing'
    })
  }

  private async setLaneStep(
    input: { tenantId: string; userId: string },
    lane: EmailGateLane,
    step: string,
    progress?: number
  ) {
    await this.updateState(input, (state) => {
      state.current_lane = lane
      state.current_step = step
      state.message = `${this.laneLabel(lane)}: ${step}`
      state[lane].current_step = step
      if (typeof progress === 'number') {
        state[lane].progress = Math.max(state[lane].progress, Math.min(100, progress))
      }
    })
  }

  private async incrementLaneTotal(
    input: { tenantId: string; userId: string },
    lane: EmailGateLane,
    key: string,
    amount = 1,
    progress?: number
  ) {
    await this.updateState(input, (state) => {
      state[lane].totals[key] = Number(state[lane].totals[key] || 0) + amount
      if (typeof progress === 'number') {
        state[lane].progress = Math.max(state[lane].progress, Math.min(100, progress))
      }
    })
  }

  private async finishLane(
    input: { tenantId: string; userId: string },
    lane: EmailGateLane,
    status: EmailGateLaneRunStatus,
    message?: string
  ) {
    await this.updateState(
      input,
      (state) => {
        state[lane].status = status
        state[lane].finished_at = nowIso()
        state[lane].duration_ms = state[lane].started_at
          ? Date.now() - new Date(state[lane].started_at).getTime()
          : 0
        state[lane].progress = 100
        state[lane].current_step = message || state[lane].current_step
        state[lane].message = message || null
        state.message = message || `${this.laneLabel(lane)} ${status}`
      },
      true
    )
  }

  private async runSpamCheckNow(input: { tenantId: string; messageId: string; workerId: string }) {
    return executeEmailSpamScan({
      data: {
        tenant_id: input.tenantId,
        message_id: input.messageId,
        worker_id: input.workerId,
      },
    } as any)
  }

  private async runLaneA(input: {
    tenantId: string
    userId: string
    scope: EmailGateScopeSettings
  }) {
    const messages = await emailGateScopeService.getScopedMessages(input)
    const currentConfigHash = emailGateLaneAService.getConfigHash(
      emailGateLaneAService.getEffectiveSettings(await emailGateLaneAService.getSettings(input))
    )
    await this.setLaneRunning(input, 'lane_a', currentConfigHash, messages.length)

    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      const baseProgress = messages.length > 0 ? Math.round((index / messages.length) * 100) : 0
      try {
        const detail = await emailGateLaneAService.getItemDetail({
          tenantId: input.tenantId,
          userId: input.userId,
          messageId: message.id,
        })
        const qualification = detail.qualification as Record<string, unknown> | null
        if (
          input.scope.only_stale &&
          qualification &&
          qualification.config_hash === currentConfigHash &&
          message.spam_state === 'done'
        ) {
          await this.setLaneStep(input, 'lane_a', 'skipping current items', baseProgress)
          await this.incrementLaneTotal(input, 'lane_a', 'skipped', 1, baseProgress)
          continue
        }
        if (message.spam_state !== 'done') {
          await this.setLaneStep(input, 'lane_a', 'Spam-Check', baseProgress)
          await emailGateLaneAService.replaySpamCheck({
            tenantId: input.tenantId,
            userId: input.userId,
            messageId: message.id,
          })
          const spamResult = await this.runSpamCheckNow({
            tenantId: input.tenantId,
            messageId: message.id,
            workerId: `email-gate-run-a-${Date.now()}`,
          })
          if (!spamResult.success) {
            await this.incrementLaneTotal(input, 'lane_a', 'spam_failed', 1, baseProgress)
            continue
          }
          await this.incrementLaneTotal(input, 'lane_a', 'spam_checked', 1, baseProgress)
        }
        await emailGateLaneAService.persistQualification({
          tenantId: input.tenantId,
          userId: input.userId,
          messageId: message.id,
          onStage: async (stage) => {
            await this.setLaneStep(input, 'lane_a', stage, baseProgress)
          },
        })
        await this.incrementLaneTotal(input, 'lane_a', 'replayed', 1, baseProgress)
      } catch {
        await this.incrementLaneTotal(input, 'lane_a', 'failed', 1, baseProgress)
      }
    }

    await this.finishLane(input, 'lane_a', 'done', 'Lane A completed')
  }

  private async runLaneB(input: {
    tenantId: string
    userId: string
    scope: EmailGateScopeSettings
  }) {
    const messages = await emailGateScopeService.getScopedMessages(input)
    const currentLaneAHash = emailGateLaneAService.getConfigHash(
      emailGateLaneAService.getEffectiveSettings(await emailGateLaneAService.getSettings(input))
    )
    const currentLaneBHash = emailGateLaneBService.getConfigHash(
      emailGateLaneBService.getEffectiveSettings(await emailGateLaneBService.getSettings(input))
    )
    await this.setLaneRunning(input, 'lane_b', currentLaneBHash, messages.length)

    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      const baseProgress = messages.length > 0 ? Math.round((index / messages.length) * 100) : 0
      try {
        if (message.spam_state !== 'done') {
          await this.setLaneStep(input, 'lane_b', 'Spam-Check', baseProgress)
          await emailGateLaneAService.replaySpamCheck({
            tenantId: input.tenantId,
            userId: input.userId,
            messageId: message.id,
          })
          const spamResult = await this.runSpamCheckNow({
            tenantId: input.tenantId,
            messageId: message.id,
            workerId: `email-gate-run-b-${Date.now()}`,
          })
          if (!spamResult.success) {
            await this.incrementLaneTotal(input, 'lane_b', 'spam_failed', 1, baseProgress)
            continue
          }
          await this.incrementLaneTotal(input, 'lane_b', 'spam_checked', 1, baseProgress)
        }

        const laneADetail = await emailGateLaneAService.getItemDetail({
          tenantId: input.tenantId,
          userId: input.userId,
          messageId: message.id,
        })
        const laneAQualification = laneADetail.qualification as Record<string, unknown> | null
        if (!laneAQualification || laneAQualification.config_hash !== currentLaneAHash) {
          await this.setLaneStep(input, 'lane_b', 'ensuring current Lane A', baseProgress)
          await emailGateLaneAService.persistQualification({
            tenantId: input.tenantId,
            userId: input.userId,
            messageId: message.id,
          })
          await this.incrementLaneTotal(input, 'lane_b', 'lane_a_replayed', 1, baseProgress)
        }

        const currentLaneA = (
          await emailGateLaneAService.getItemDetail({
            tenantId: input.tenantId,
            userId: input.userId,
            messageId: message.id,
          })
        ).qualification as Record<string, unknown> | null
        const gateDecision = String(currentLaneA?.gate_decision || '')
        if (!['keep_low', 'keep_normal', 'keep_high'].includes(gateDecision)) {
          await this.incrementLaneTotal(input, 'lane_b', 'skipped', 1, baseProgress)
          continue
        }

        const laneBDetail = await emailGateLaneBService.getItemDetail({
          tenantId: input.tenantId,
          userId: input.userId,
          messageId: message.id,
        })
        const semantic = laneBDetail.semantic as Record<string, unknown> | null
        // Hash equality alone is not "current": Lane B stamps its failure rows with the current
        // config hash, so an `unavailable` result from a semantic-service outage must stay
        // eligible for the re-walk.
        if (
          input.scope.only_stale &&
          semantic &&
          semantic.config_hash === currentLaneBHash &&
          !isSemanticFailureStatus(semantic.semantic_status)
        ) {
          await this.incrementLaneTotal(input, 'lane_b', 'skipped', 1, baseProgress)
          continue
        }

        await emailGateLaneBService.persistSemantic({
          tenantId: input.tenantId,
          userId: input.userId,
          messageId: message.id,
          onStage: async (stage) => {
            await this.setLaneStep(input, 'lane_b', stage, baseProgress)
          },
        })
        await this.incrementLaneTotal(input, 'lane_b', 'replayed', 1, baseProgress)
      } catch {
        await this.incrementLaneTotal(input, 'lane_b', 'failed', 1, baseProgress)
      }
    }

    await this.finishLane(input, 'lane_b', 'done', 'Lane B completed')
  }

  private async runLaneC(input: {
    tenantId: string
    userId: string
    scope: EmailGateScopeSettings
  }) {
    const currentLaneCHash = emailGateLaneCService.getConfigHash(
      await emailGateLaneCService.getSettings(input)
    )
    await this.setLaneRunning(input, 'lane_c', currentLaneCHash)
    await this.setLaneStep(input, 'lane_c', 'readiness check', 10)
    const readiness = await emailGateLaneCService.getReadiness(input)
    await this.updateState(input, (state) => {
      state.lane_c.totals = {
        total_docs: Number((readiness as any).total_docs || 0),
        eligible_docs: Number((readiness as any).eligible_docs || 0),
        training_docs: Number((readiness as any).training_docs || 0),
      }
    })

    if (!(readiness as any).ready) {
      await this.finishLane(input, 'lane_c', 'not_ready', 'Lane C corpus not ready')
      return
    }

    const models = await emailGateLaneCService.listModels({ tenantId: input.tenantId })
    const currentPublished = models.find((model: any) => model.status === 'published')
    const currentLaneCSettings = await emailGateLaneCService.getSettings(input)
    const currentConfigPayload = JSON.stringify({
      settings: currentLaneCSettings,
      scope: input.scope,
    })
    const publishedConfigPayload = currentPublished
      ? JSON.stringify((currentPublished as any).config_json ?? null)
      : null

    if (
      input.scope.only_stale &&
      currentPublished &&
      publishedConfigPayload === currentConfigPayload
    ) {
      await this.finishLane(input, 'lane_c', 'done', 'Lane C already current for this scope')
      return
    }

    await this.setLaneStep(input, 'lane_c', 'training topics', 40)
    const trained = await emailGateLaneCService.train(input)
    await this.updateState(input, (state) => {
      state.lane_c.totals.model_count = Number(state.lane_c.totals.model_count || 0) + 1
      state.lane_c.totals.topic_count = Number((trained as any).validation_json?.topic_count || 0)
    })

    await this.setLaneStep(input, 'lane_c', 'validating model', 70)
    const validated = await emailGateLaneCService.validateModel({
      tenantId: input.tenantId,
      modelId: trained.id,
    })
    if (validated.status === 'failed') {
      await this.finishLane(input, 'lane_c', 'error', 'Lane C validation failed')
      return
    }

    await this.setLaneStep(input, 'lane_c', 'publishing model', 90)
    const published = await emailGateLaneCService.publishModel({
      tenantId: input.tenantId,
      modelId: trained.id,
    })
    await this.updateState(input, (state) => {
      state.lane_c.totals.published_models = Number(state.lane_c.totals.published_models || 0) + 1
      state.lane_c.message = published.id
    })
    await this.finishLane(input, 'lane_c', 'done', 'Lane C published')
  }

  private async runLaneD(input: {
    tenantId: string
    userId: string
    scope: EmailGateScopeSettings
  }) {
    const messages = await emailGateScopeService.getScopedMessages(input)
    const currentLaneDHash = emailGateLaneDService.getConfigHash(
      emailGateLaneDService.getEffectiveSettings(await emailGateLaneDService.getSettings(input))
    )
    await this.setLaneRunning(input, 'lane_d', currentLaneDHash, messages.length)

    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      const baseProgress = messages.length > 0 ? Math.round((index / messages.length) * 100) : 0
      try {
        const detail = await emailGateLaneDService.getItemDetail({
          tenantId: input.tenantId,
          userId: input.userId,
          messageId: message.id,
        })
        const persisted = (detail.lane_d as Record<string, unknown> | null) || null
        if (input.scope.only_stale && persisted && persisted.config_hash === currentLaneDHash) {
          await this.setLaneStep(input, 'lane_d', 'skipping current items', baseProgress)
          await this.incrementLaneTotal(input, 'lane_d', 'skipped', 1, baseProgress)
          continue
        }

        await this.setLaneStep(input, 'lane_d', 'composing final decision', baseProgress)
        const result = await emailGateLaneDService.persistDecision({
          tenantId: input.tenantId,
          userId: input.userId,
          messageId: message.id,
        })
        await this.incrementLaneTotal(input, 'lane_d', 'replayed', 1, baseProgress)
        await this.incrementLaneTotal(
          input,
          'lane_d',
          `takeover_${result.takeover_status}`,
          1,
          baseProgress
        )
      } catch {
        await this.incrementLaneTotal(input, 'lane_d', 'failed', 1, baseProgress)
      }
    }

    await this.finishLane(input, 'lane_d', 'done', 'Lane D completed')
  }

  private async executeRun(input: {
    tenantId: string
    userId: string
    mode: EmailGateRunMode
    scope: EmailGateScopeSettings
  }) {
    const key = this.getKey(input.tenantId, input.userId)
    try {
      if (input.mode === 'lane_a') {
        await this.runLaneA(input)
      } else if (input.mode === 'lane_b') {
        await this.runLaneB(input)
      } else if (input.mode === 'lane_c') {
        await this.runLaneC(input)
      } else if (input.mode === 'lane_d') {
        await this.runLaneD(input)
      } else {
        await this.runLaneA(input)
        await this.updateState(input, (state) => {
          state.lane_b.status = 'running'
          state.current_lane = 'lane_b'
        })
        await this.runLaneB(input)
        await this.updateState(input, (state) => {
          state.lane_c.status = 'running'
          state.current_lane = 'lane_c'
        })
        await this.runLaneC(input)
      }

      await this.updateState(
        input,
        (state) => {
          state.status = 'done'
          state.finished_at = nowIso()
          state.current_lane = null
          state.current_step = null
          state.message = 'Run completed'
          state.duration_ms = state.started_at
            ? Date.now() - new Date(state.started_at).getTime()
            : 0
        },
        true
      )
    } finally {
      const state = this.activeStates.get(key)
      if (state) {
        state.duration_ms = state.started_at ? Date.now() - new Date(state.started_at).getTime() : 0
        state.message = state.status === 'done' ? 'Run completed' : state.message
        state.current_lane = null
        state.current_step = null
        state.lane_a.progress = state.lane_a.status === 'done' ? 100 : state.lane_a.progress
        state.lane_b.progress = state.lane_b.status === 'done' ? 100 : state.lane_b.progress
        state.lane_c.progress =
          state.lane_c.status === 'done'
            ? 100
            : state.lane_c.status === 'not_ready'
              ? state.lane_c.progress
              : state.lane_c.progress
        state.lane_d.progress = state.lane_d.status === 'done' ? 100 : state.lane_d.progress
        state.overall_progress = this.computeOverallProgress(state)
        await this.saveSnapshot(input.tenantId, input.userId, state)
      }
      this.activeRuns.delete(key)
    }
  }
}

export const emailGateRunService = new EmailGateRunService()
