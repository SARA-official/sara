import { createHash, randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { isFossWelcomeInstallation } from './authIdentity'
import { type OnboardingLocale, onboardingLocaleSchema } from '../onboardingWorkspaceState'

export { isFossWelcomeInstallation }

type Db = Kysely<Database>
const SESSION_DURATION_SECONDS = 30 * 60
const OPERATION_LEASE_SECONDS = 5 * 60
export const setupCookieName = 'sara_welcome_setup'
export const setupCredentialPattern = /^[A-Za-z0-9_-]{43}$/

export interface FossSetupProgress {
  locale: OnboardingLocale
  name: string | null
  installationId: string
  tenantId: string
  technicalUserId: string
  model: FossSetupModelState | null
  owner: FossSetupOwnerState | null
}

export interface FossSetupModelState {
  providerId: string
  credentialId?: string
  modelId?: string
  effort?: string
  budgetUsd: string
  baseUrl?: string
  greeting?: { id: string; role: 'assistant'; content: string; language?: string }
  greetingRequests?: FossSetupGreetingRequest[]
  models?: unknown[]
  discoveryStatus?: 'pending' | 'failed' | 'ready'
  discoveryProblem?: FossSetupProblem
  editingConnection?: boolean
}

export type FossSetupProblem = 'key' | 'unreachable' | 'incomplete-models'

export interface FossSetupGreetingRequest {
  id: string
  selection: string
  invalidResponse?: true
}

export interface FossSetupOwnerState {
  operationId: string
  email: string
  userId?: string
  threadId?: string
}

type SetupRow = {
  onboarding_locale: string
  display_name: string | null
  installation_uuid: string
  tenant_id: string | null
  technical_user_id: string | null
  model_state: FossSetupModelState | null
  owner_state: FossSetupOwnerState | null
}
const setupProjection = sql`onboarding_locale, display_name, installation_uuid, tenant_id,
  technical_user_id, model_state, owner_state`

export function setupUnavailable() {
  return new OperationError('Installation setup is unavailable.', 'FOSS_SETUP_UNAVAILABLE', 404)
}

export function setupAccessRequired() {
  return new OperationError('The setup access is invalid or has expired.', 'FOSS_SETUP_ACCESS_REQUIRED', 401)
}

function setupSecret() {
  return randomBytes(32).toString('base64url')
}

function hashSetupSecret(secret: string) {
  return createHash('sha256').update(secret).digest('hex')
}

function progress(row: SetupRow): FossSetupProgress {
  if (!row.tenant_id || !row.technical_user_id) throw setupUnavailable()
  return {
    locale: onboardingLocaleSchema.parse(row.onboarding_locale),
    name: row.display_name,
    installationId: row.installation_uuid,
    tenantId: row.tenant_id,
    technicalUserId: row.technical_user_id,
    model: row.model_state,
    owner: row.owner_state,
  }
}

/** Only the host-local installer may invoke this; it has no HTTP route. */
export async function issueFossSetupToken(
  db: Db,
  provision: (installation: {
    installationId: string
    tenantId: string | null
    technicalUserId: string | null
    owner: FossSetupOwnerState | null
  }) => Promise<{ tenantId: string; technicalUserId: string }>,
  recover: boolean,
): Promise<{ kind: 'issued'; token: string } | { kind: 'issued-already' | 'active-session' | 'claimed' }> {
  if (!isFossWelcomeInstallation()) throw setupUnavailable()

  // Persist the installation ID before provisioning external resources so a
  // failed run can identify the same technical identity and workspace.
  await sql`
    INSERT INTO public.foss_welcome_setup DEFAULT VALUES ON CONFLICT DO NOTHING
  `.execute(db)
  return db.transaction().execute(async transaction => {
    const result = await sql<SetupRow & {
      claimed_at: Date | null; leased: boolean; valid_token: boolean; valid_session: boolean
    }>`
      SELECT ${setupProjection}, claimed_at,
        coalesce(lease_expires_at > clock_timestamp(), false) AS leased,
        token_hash IS NOT NULL AND coalesce(
          issued_at > clock_timestamp() - make_interval(secs => ${SESSION_DURATION_SECONDS}), false
        ) AS valid_token,
        session_hash IS NOT NULL AND coalesce(session_expires_at > clock_timestamp(), false) AS valid_session
      FROM public.foss_welcome_setup WHERE installation_id FOR UPDATE
    `.execute(transaction)
    const row = result.rows[0]
    if (!row) throw setupUnavailable()
    if (row.claimed_at) return { kind: 'claimed' }
    if (!recover && row.valid_session) return { kind: 'active-session' }
    if (!recover && row.valid_token) return { kind: 'issued-already' }
    if (row.leased) throw setupOperationBusy()
    const actor = await provision({
      installationId: row.installation_uuid,
      tenantId: row.tenant_id,
      technicalUserId: row.technical_user_id,
      owner: row.owner_state,
    })
    const token = setupSecret()
    await sql`
      UPDATE public.foss_welcome_setup
      SET token_hash = ${hashSetupSecret(token)}, session_hash = NULL, session_expires_at = NULL,
          issued_at = clock_timestamp(), authorized_at = NULL, tenant_id = ${actor.tenantId},
          technical_user_id = ${actor.technicalUserId}, lease_kind = NULL, lease_expires_at = NULL
      WHERE installation_id
    `.execute(transaction)
    return { kind: 'issued', token }
  })
}

export async function isFossSetupOpen(db: Db) {
  const result = await sql`
    SELECT installation_id FROM public.foss_welcome_setup
    WHERE installation_id AND claimed_at IS NULL AND issued_at IS NOT NULL
      AND tenant_id IS NOT NULL AND technical_user_id IS NOT NULL
  `.execute(db)
  return result.rows.length > 0
}

export async function authorizeFossSetup(db: Db, token: string) {
  const session = setupSecret()
  const result = await sql<SetupRow>`
    UPDATE public.foss_welcome_setup
    SET session_hash = ${hashSetupSecret(session)}, session_expires_at = clock_timestamp() + make_interval(secs => ${SESSION_DURATION_SECONDS}),
        token_hash = NULL, authorized_at = clock_timestamp()
    WHERE installation_id AND claimed_at IS NULL AND token_hash = ${hashSetupSecret(token)}
      AND issued_at > clock_timestamp() - make_interval(secs => ${SESSION_DURATION_SECONDS})
      AND tenant_id IS NOT NULL AND technical_user_id IS NOT NULL
    RETURNING ${setupProjection}
  `.execute(db)
  if (!result.rows[0]) throw setupAccessRequired()
  return { progress: progress(result.rows[0]), session, maxAge: SESSION_DURATION_SECONDS }
}

/** The first account of a finished setup. */
export async function readClaimedFossOwner(db: Db) {
  const result = await sql<{ owner_state: FossSetupOwnerState | null }>`
    SELECT owner_state FROM public.foss_welcome_setup WHERE installation_id AND claimed_at IS NOT NULL
  `.execute(db)
  return result.rows[0]?.owner_state
}

function activeSetupSession(session: string) {
  if (!setupCredentialPattern.test(session)) throw setupAccessRequired()
  return sql`
    installation_id AND claimed_at IS NULL AND session_expires_at > clock_timestamp()
    AND session_hash = ${hashSetupSecret(session)}
  `
}

export async function readFossSetupProgress(db: Db, session: string) {
  const result = await sql<SetupRow>`
    SELECT ${setupProjection} FROM public.foss_welcome_setup WHERE ${activeSetupSession(session)}
  `.execute(db)
  if (!result.rows[0]) throw setupAccessRequired()
  return progress(result.rows[0])
}

export async function writeFossSetupName(db: Db, session: string, name: string) {
  const result = await sql<SetupRow>`
    UPDATE public.foss_welcome_setup SET display_name = ${name} WHERE ${activeSetupSession(session)}
    RETURNING ${setupProjection}
  `.execute(db)
  if (!result.rows[0]) throw setupAccessRequired()
  return progress(result.rows[0])
}

export async function writeFossSetupLocale(db: Db, session: string, locale: OnboardingLocale) {
  const result = await sql<SetupRow>`
    UPDATE public.foss_welcome_setup SET onboarding_locale = ${locale} WHERE ${activeSetupSession(session)}
    RETURNING ${setupProjection}
  `.execute(db)
  if (!result.rows[0]) throw setupAccessRequired()
  return progress(result.rows[0])
}

function setupOperationBusy() {
  return new OperationError('An installation setup operation is already in progress.', 'FOSS_SETUP_BUSY', 409)
}

export async function beginFossSetupOperation(db: Db, session: string, kind: 'model' | 'owner') {
  const result = await sql<SetupRow & { lease_generation: number }>`
    UPDATE public.foss_welcome_setup
    SET lease_generation = lease_generation + 1, lease_kind = ${kind},
        lease_expires_at = clock_timestamp() + make_interval(secs => ${OPERATION_LEASE_SECONDS})
    WHERE ${activeSetupSession(session)} AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
    RETURNING ${setupProjection}, lease_generation
  `.execute(db)
  const row = result.rows[0]
  if (!row) {
    await readFossSetupProgress(db, session)
    throw setupOperationBusy()
  }
  return { generation: row.lease_generation, progress: progress(row) }
}

export interface FossSetupOperationUpdate {
  model?: FossSetupModelState | null
  owner?: FossSetupOwnerState | null
  claimed?: boolean
}

async function writeFossSetupOperation(
  db: Db,
  session: string,
  generation: number,
  update: FossSetupOperationUpdate,
  release: boolean,
) {
  if (!setupCredentialPattern.test(session)) throw setupAccessRequired()
  const claimed = release && update.claimed === true
  if (claimed && (!update.owner?.userId || !update.owner.threadId)) {
    throw new OperationError('The owner handoff is incomplete.', 'FOSS_SETUP_HANDOFF_INCOMPLETE', 409)
  }
  const modelState = claimed ? sql`NULL` :
    update.model === undefined ? sql`model_state` : sql`${JSON.stringify(update.model)}::jsonb`
  const result = await sql<SetupRow>`
    UPDATE public.foss_welcome_setup
    SET model_state = ${modelState}, display_name = ${claimed ? sql`NULL` : sql`display_name`},
        owner_state = ${update.owner === undefined ? sql`owner_state` : sql`${JSON.stringify(update.owner)}::jsonb`},
        lease_kind = ${release ? sql`NULL` : sql`lease_kind`},
        lease_expires_at = ${release ? sql`NULL` : sql`clock_timestamp() + make_interval(secs => ${OPERATION_LEASE_SECONDS})`},
        claimed_at = ${claimed ? sql`clock_timestamp()` : sql`claimed_at`},
        session_hash = ${claimed ? sql`NULL` : sql`session_hash`},
        session_expires_at = ${claimed ? sql`NULL` : sql`session_expires_at`}
    WHERE installation_id AND claimed_at IS NULL
      AND session_hash = ${hashSetupSecret(session)} AND lease_generation = ${generation}
      AND lease_expires_at > clock_timestamp()
      AND (${update.owner !== undefined || claimed} IS NOT TRUE OR lease_kind = 'owner')
      AND (${update.model !== undefined} IS NOT TRUE OR lease_kind = 'model')
    RETURNING ${setupProjection}
  `.execute(db)
  if (!result.rows[0]) throw setupOperationBusy()
  return progress(result.rows[0])
}

export function checkpointFossSetupOperation(
  db: Db, session: string, generation: number, update: FossSetupOperationUpdate = {},
) {
  return writeFossSetupOperation(db, session, generation, update, false)
}

export function finishFossSetupOperation(
  db: Db, session: string, generation: number, update: FossSetupOperationUpdate = {},
) {
  return writeFossSetupOperation(db, session, generation, update, true)
}
