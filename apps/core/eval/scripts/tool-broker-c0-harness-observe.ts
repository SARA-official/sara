import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import dotenv from 'dotenv'
import { Kysely, PostgresDialect, sql } from 'kysely'
import * as pg from 'pg'

import { emitC0ObserverOutput } from '../toolbroker/C0ObserverProtocol'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({
  path:
    process.env.SARA_CHAT_SMOKE_ENV_FILE ?? resolve(process.cwd(), '../../.env.chat-smoke.local'),
  override: false,
  quiet: true,
})

function loadSampleCount(): number {
  const raw = process.env.TOOL_BROKER_C0_HARNESS_LOAD_SAMPLES?.trim()
  if (!raw) return 3
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
    throw new Error('TOOL_BROKER_C0_HARNESS_LOAD_SAMPLES must be an integer between 1 and 10.')
  }
  return parsed
}

async function resolveTargetTenantId(db: any): Promise<string> {
  const explicit = process.env.SARA_C0_HARNESS_TENANT_ID?.trim()
  if (explicit) return explicit
  const rows = await db
    .selectFrom('uconnector_connection')
    .select('tenant_id')
    .distinct()
    .where('status', '=', 'connected')
    .where('auth_state', '=', 'verified')
    .whereRef('auth_verified_revision', '=', 'credential_revision')
    .whereRef('auth_verified_config_fingerprint', '=', 'auth_config_fingerprint')
    .where('display_name', 'ilike', '%moco%')
    .execute()
  if (rows.length !== 1) {
    throw new Error(
      'The C0 harness requires exactly one verified MOCO tenant or SARA_C0_HARNESS_TENANT_ID.'
    )
  }
  return rows[0].tenant_id
}

async function createEphemeralSmokePrincipal(
  db: any,
  tenantId: string
): Promise<{
  userId: string
  email: string
  password: string
  cleanup: () => Promise<void>
}> {
  const nonce = randomUUID()
  const email = `c0-harness-${nonce}@getsara.test`
  const password = `${randomUUID()}!Aa1`
  const userId = randomUUID()
  try {
    await sql`
      insert into auth.users (
        instance_id,
        id,
        aud,
        role,
        email,
        encrypted_password,
        email_confirmed_at,
        confirmation_token,
        recovery_token,
        email_change_token_new,
        email_change,
        email_change_token_current,
        reauthentication_token,
        raw_app_meta_data,
        raw_user_meta_data,
        created_at,
        updated_at,
        is_sso_user,
        is_anonymous
      ) values (
        '00000000-0000-0000-0000-000000000000'::uuid,
        ${userId}::uuid,
        'authenticated',
        'authenticated',
        ${email},
        crypt(${password}, gen_salt('bf')),
        now(),
        '',
        '',
        '',
        '',
        '',
        '',
        ${JSON.stringify({ provider: 'email', providers: ['email'], tenant_id: tenantId })}::jsonb,
        ${JSON.stringify({ tenant_id: tenantId, full_name: 'C0 Harness Operator' })}::jsonb,
        now(),
        now(),
        false,
        false
      )
    `.execute(db)
    await sql`
      insert into auth.identities (
        provider_id,
        user_id,
        identity_data,
        provider,
        last_sign_in_at,
        created_at,
        updated_at
      ) values (
        ${email},
        ${userId}::uuid,
        ${JSON.stringify({
          sub: userId,
          email,
          email_verified: true,
          phone_verified: false,
        })}::jsonb,
        'email',
        now(),
        now(),
        now()
      )
    `.execute(db)
    await db
      .insertInto('user_profiles')
      .values({
        id: userId,
        user_id: userId,
        email,
        full_name: 'C0 Harness Operator',
        tenant_id: tenantId,
        role: 'admin',
      })
      .onConflict((conflict: any) =>
        conflict.column('user_id').doUpdateSet({
          email,
          full_name: 'C0 Harness Operator',
          tenant_id: tenantId,
          role: 'admin',
          updated_at: new Date(),
        })
      )
      .execute()
    await db
      .insertInto('user_roles')
      .values({ user_id: userId, tenant_id: tenantId, role: 'admin' })
      .onConflict((conflict: any) => conflict.columns(['user_id', 'tenant_id']).doNothing())
      .execute()
  } catch (error) {
    await Promise.allSettled([
      db.deleteFrom('user_roles').where('user_id', '=', userId).execute(),
      db.deleteFrom('user_profiles').where('user_id', '=', userId).execute(),
    ])
    await sql`delete from auth.identities where user_id = ${userId}::uuid`.execute(db)
    await sql`delete from auth.users where id = ${userId}::uuid`.execute(db)
    throw error
  }
  return {
    userId,
    email,
    password,
    cleanup: async () => {
      const profileCleanup = await Promise.allSettled([
        db.deleteFrom('user_roles').where('user_id', '=', userId).execute(),
        db.deleteFrom('user_profiles').where('user_id', '=', userId).execute(),
      ])
      await sql`delete from auth.identities where user_id = ${userId}::uuid`.execute(db)
      await sql`delete from auth.users where id = ${userId}::uuid`.execute(db)
      const failure = profileCleanup.find((result) => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    },
  }
}

async function main(): Promise<void> {
  const [
    { closeRedisConnection },
    { C0HarnessObservationCollector },
    { PublicChatHarnessProcessProbe },
    { ToolBrokerQueueSloService },
    { ToolBrokerRolloutDrillService },
    { ToolBrokerRolloutService },
  ] = await Promise.all([
    import('../../src/config/redis'),
    import('../toolbroker/C0HarnessObservationCollector'),
    import('../toolbroker/PublicChatHarnessProcessProbe'),
    import('../../src/toolbroker/rollout/ToolBrokerQueueSloService'),
    import('../../src/toolbroker/rollout/ToolBrokerRolloutDrillService'),
    import('../../src/toolbroker/rollout/ToolBrokerRolloutService'),
  ])
  const adminConnectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() || process.env.ADMIN_DATABASE_URL?.trim()
  if (!adminConnectionString) {
    throw new Error('SARA_MIGRATION_DATABASE_URL or ADMIN_DATABASE_URL is required.')
  }
  const adminPool = new pg.Pool({ connectionString: adminConnectionString, max: 4 })
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: adminPool }) })
  let runError: unknown = null
  try {
    await runOperationalObservation({
      db,
      C0HarnessObservationCollector,
      PublicChatHarnessProcessProbe,
      ToolBrokerQueueSloService,
      ToolBrokerRolloutDrillService,
      ToolBrokerRolloutService,
    })
  } catch (error) {
    runError = error
  }
  const cleanup = await Promise.allSettled([closeRedisConnection(), db.destroy()])
  const cleanupFailures = cleanup.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : []
  )
  if (runError || cleanupFailures.length > 0) {
    throw new AggregateError(
      [...(runError ? [runError] : []), ...cleanupFailures],
      'C0 operational observer execution or process cleanup failed.'
    )
  }
}

async function runOperationalObservation(input: {
  db: Kysely<any>
  C0HarnessObservationCollector: typeof import('../toolbroker/C0HarnessObservationCollector').C0HarnessObservationCollector
  PublicChatHarnessProcessProbe: typeof import('../toolbroker/PublicChatHarnessProcessProbe').PublicChatHarnessProcessProbe
  ToolBrokerQueueSloService: typeof import('../../src/toolbroker/rollout/ToolBrokerQueueSloService').ToolBrokerQueueSloService
  ToolBrokerRolloutDrillService: typeof import('../../src/toolbroker/rollout/ToolBrokerRolloutDrillService').ToolBrokerRolloutDrillService
  ToolBrokerRolloutService: typeof import('../../src/toolbroker/rollout/ToolBrokerRolloutService').ToolBrokerRolloutService
}): Promise<void> {
  const {
    db,
    C0HarnessObservationCollector,
    PublicChatHarnessProcessProbe,
    ToolBrokerQueueSloService,
    ToolBrokerRolloutDrillService,
    ToolBrokerRolloutService,
  } = input
  const authenticatedTenantId = await resolveTargetTenantId(db)
  const smokePrincipal = await createEphemeralSmokePrincipal(db, authenticatedTenantId)
  const queueSlo = new ToolBrokerQueueSloService()

  const drillTenantId = randomUUID()
  let runError: unknown = null
  try {
    await db
      .insertInto('tenant')
      .values({ id: drillTenantId, name: `c0-rollout-drill-${drillTenantId.slice(0, 8)}` })
      .execute()
    const rollout = new ToolBrokerRolloutService(db)
    const opportunity = { capabilityId: 'opportunity.research', capabilityVersion: '1.0.0' }
    const caseResearch = { capabilityId: 'case.research', capabilityVersion: '1.0.0' }
    await rollout.requestDecision({
      tenantId: drillTenantId,
      ...opportunity,
      idempotencyKey: 'c0-drill-opportunity-shadow',
      toStage: 'shadow',
      reason: 'Establish an isolated shadow state for the C0 disable/restore drill.',
    })
    await rollout.requestDecision({
      tenantId: drillTenantId,
      ...caseResearch,
      idempotencyKey: 'c0-drill-case-shadow',
      toStage: 'shadow',
      reason: 'Establish an unrelated isolated capability control.',
    })

    const collector = new C0HarnessObservationCollector(
      new PublicChatHarnessProcessProbe(db, authenticatedTenantId, {
        processEnv: {
          SARA_CHAT_SMOKE_EMAIL: smokePrincipal.email,
          SARA_CHAT_SMOKE_PASSWORD: smokePrincipal.password,
        },
      }),
      queueSlo,
      new ToolBrokerRolloutDrillService(rollout)
    )
    const result = await collector.collect({
      loadSampleCount: loadSampleCount(),
      rolloutDrillInput: {
        tenantId: drillTenantId,
        capability: opportunity,
        unrelatedCapability: caseResearch,
        drillKey: `c0-operational-${Date.now()}`,
      },
    })
    emitC0ObserverOutput({
      schema: 'sara.toolbroker.c0-observer-output.v1',
      kind: 'harness',
      observations: result.observations,
      operational_evidence: result.operational_evidence,
    })
    if (!result.operational_evidence.passed) process.exitCode = 1
  } catch (error) {
    runError = error
  }
  const cleanup = await Promise.allSettled([
    db.deleteFrom('tenant').where('id', '=', drillTenantId).execute(),
    smokePrincipal.cleanup(),
    queueSlo.close(),
  ])
  const failures = cleanup.filter((result) => result.status === 'rejected')
  if (failures.length > 0) {
    throw new AggregateError(
      [
        ...(runError ? [runError] : []),
        ...failures.map((failure) => (failure as PromiseRejectedResult).reason),
      ],
      'C0 harness execution or cleanup failed.'
    )
  }
  if (runError) throw runError
}

void main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    })}\n`
  )
  process.exitCode = 1
})
