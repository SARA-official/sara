import { performance } from 'node:perf_hooks'
import { sql } from 'kysely'

import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

/** How long one answer serves further requests of the same sign-in. */
const REUSE_MS = 5_000
/** How old the last yes may be while the database gives no answer. */
const LAST_YES_MS = 12_000
/** How long to wait while the last yes can stand in for the answer. */
const SHORT_WAIT_MS = 3_000
/** Otherwise as long as the pool waits for a connection: an ordinary request would still succeed then. */
const LONG_WAIT_MS = 10_000
/** How often responses that are still open are checked. Together with REUSE_MS this stays below 15 s. */
const OPEN_RESPONSE_CHECK_MS = 4_000
const NOT_INSTALLED_RETRY_MS = 30_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** One sign-in at the auth server, as the verified access token names it. */
export interface SignIn {
  sessionId?: string
  /** The account that signed in, for a guest his own. */
  userId: string
  tenantId?: string
}

/** The part of a response that ends it, whatever is being sent. */
export interface OpenResponse {
  destroy(): unknown
  /** Its `close` has already happened and will not come again. */
  readonly destroyed?: boolean
  once(event: 'close', listener: () => void): unknown
}

/** The database gave no answer in time. That says nothing about the sign-in. */
export class SignInCheckUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The sign-in could not be checked', { cause })
    this.name = 'SignInCheckUnavailableError'
  }
}

/** The functions of V20261229224500 are missing, or Auth has not created its tables yet. */
export function signInFunctionsMissing(error: unknown): boolean {
  return ['42883', '42P01', '3F000'].includes(String((error as { code?: unknown } | null)?.code))
}

async function askDatabase(signIn: SignIn): Promise<boolean> {
  // Only when a token names a session: code without a database may verify tokens too.
  const { getDatabase } = await import('../config/database')
  // The same context as the membership lookup that follows, so the connection is set up only once.
  const context = { tenantId: signIn.tenantId ?? null, userId: signIn.userId, tenantRole: 'user', isPlatformAdmin: false }
  const { rows } = await runWithDatabaseTenantContext(context, () => sql<{ active: boolean }>`
    SELECT public.auth_session_exists_v1(${signIn.sessionId}::uuid, ${signIn.userId}::uuid) AS active`.execute(getDatabase()))
  return rows[0]?.active === true
}

/**
 * Does the sign-in behind an access token still exist? The signature alone stays valid for up to an
 * hour after signing out. Each Core process remembers an answer for a few seconds, so processes need
 * not tell each other anything.
 */
export class SignInSessions {
  private readonly known = new Map<string, { active: boolean; at: number }>()
  private readonly asking = new Map<string, Promise<boolean>>()
  private readonly open = new Map<string, { signIn: SignIn; responses: Set<OpenResponse> }>()
  private timer: ReturnType<typeof setInterval> | undefined
  private notInstalledUntil = 0

  constructor(
    private readonly ask: (signIn: SignIn) => Promise<boolean> = askDatabase,
    private readonly now: () => number = () => performance.now()
  ) {}

  /**
   * False only when the database says that the sign-in is gone. A token without a session (services,
   * tools, tests) and an installation without the functions count by their signature.
   */
  async isActive(signIn: SignIn): Promise<boolean> {
    if (!signIn.sessionId || !UUID.test(signIn.sessionId) || this.now() < this.notInstalledUntil) return true
    const key = keyOf(signIn)
    const known = this.known.get(key)
    if (known && this.now() - known.at < REUSE_MS) return known.active
    const lastYesStands = known?.active === true && this.now() - known.at + SHORT_WAIT_MS < LAST_YES_MS
    const answer = this.asking.get(key) ?? this.start(key, signIn)
    try {
      return await withinLimit(answer, lastYesStands ? SHORT_WAIT_MS : LONG_WAIT_MS, () => {
        // It may never come, so the next request asks anew.
        if (this.asking.get(key) === answer) this.asking.delete(key)
      })
    } catch (error) {
      if (signInFunctionsMissing(error)) {
        if (!this.notInstalledUntil) console.warn('[auth] Signed-out sessions cannot be checked yet: migration own_sign_ins is missing')
        this.notInstalledUntil = this.now() + NOT_INSTALLED_RETRY_MS
        return true
      }
      if (known?.active && this.now() - known.at < LAST_YES_MS) return true
      throw new SignInCheckUnavailableError(error)
    }
  }

  /** Ends this response soon after its sign-in ends: a chat stream, an export, an upload. */
  watch(signIn: SignIn, response: OpenResponse | undefined): void {
    // A browser that cancelled its request may be gone before the check has answered.
    if (!signIn.sessionId || !response?.once || response.destroyed) return
    const key = keyOf(signIn)
    const entry = this.open.get(key) ?? { signIn, responses: new Set<OpenResponse>() }
    entry.responses.add(response)
    this.open.set(key, entry)
    response.once('close', () => {
      entry.responses.delete(response)
      if (entry.responses.size === 0 && this.open.get(key) === entry) this.open.delete(key)
      if (this.open.size === 0) this.stop()
    })
    this.timer ??= setInterval(() => void this.checkOpenResponses(), OPEN_RESPONSE_CHECK_MS).unref()
  }

  async checkOpenResponses(): Promise<void> {
    await Promise.all([...this.open.values()].map(async ({ signIn, responses }) => {
      // Without an answer the response stays open and is checked again.
      if (await this.isActive(signIn).catch(() => true)) return
      for (const response of responses) response.destroy()
    }))
  }

  /** After ending sign-ins here, this process does not wait for its own memory. */
  forget(): void {
    this.known.clear()
    this.asking.clear()
  }

  private start(key: string, signIn: SignIn): Promise<boolean> {
    const at = this.now()
    const asking = this.ask(signIn).then((active) => {
      // Not after `forget`: this answer may be older than the end of the sign-in.
      if (this.asking.get(key) === asking) {
        this.known.delete(key)
        this.dropOld()
        this.known.set(key, { active, at })
      }
      this.notInstalledUntil = 0
      return active
    }).finally(() => { if (this.asking.get(key) === asking) this.asking.delete(key) })
    this.asking.set(key, asking)
    return asking
  }

  private dropOld(): void {
    // Written in order of time, so the first recent entry ends the search.
    for (const [key, { at }] of this.known) {
      if (this.now() - at < LAST_YES_MS) break
      this.known.delete(key)
    }
  }

  private stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }
}

const keyOf = (signIn: SignIn) => `${signIn.sessionId}:${signIn.userId}`

async function withinLimit(answer: Promise<boolean>, limitMs: number, giveUp: () => void): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      giveUp()
      reject(new Error(`No answer within ${limitMs} ms`))
    }, limitMs)
  })
  try {
    return await Promise.race([answer, limit])
  } finally {
    clearTimeout(timer)
  }
}

export const signInSessions = new SignInSessions()
