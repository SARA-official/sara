export type RuntimeRevisionScope = 'model' | 'capability_graph' | 'chat_constants' | 'chat_user_context' | 'chat_instructions'

/** The counter that follows a user's data: all of it, or only what a chat's rules and rights are read from. */
export function userDataCounter(scope: RuntimeRevisionScope): 'user' | 'instruction' | undefined {
  return scope === 'chat_user_context' ? 'user' : scope === 'chat_instructions' ? 'instruction' : undefined
}

export interface RuntimeEpochSnapshot {
  revision: string
  /** Monotone persisted counters prevent an older concurrent read replacing a newer one. */
  epochs?: readonly string[]
  /** Pricing and admitted-memory validity can change without a database write. */
  validUntil: number | null
}

type Input = { database: object; tenantId: string; actorKey: string; scope: RuntimeRevisionScope }
type Entry = { token: string; snapshot: RuntimeEpochSnapshot }

/** Process-local revision DATA only. Notifications invalidate; they never supply authority. */
export class RuntimeConfigurationEpochCache {
  private readonly entries = new WeakMap<object, Map<string, Entry>>()
  private readonly pending = new WeakMap<object, Map<string, Promise<string>>>()
  private readonly versions = new Map<string, number>()
  private connectionVersion = 0
  private connected = false

  constructor(private readonly read: (input: Input) => Promise<RuntimeEpochSnapshot>,
    private readonly now: () => number = Date.now) {}

  /** Called before connecting and on disconnect: no pre-disconnect snapshot can survive. */
  transportChanged(connected: boolean): void {
    this.connectionVersion += 1
    this.connected = connected
  }

  transportReady(): void { this.connected = true }

  invalidate(tenantId: string | null, scope: 'config' | 'user'): void {
    const key = `${scope}:${tenantId ?? 'global'}`
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1)
  }

  private token(input: Input): string {
    const keys = [`config:global`, `config:${input.tenantId}`]
    // Every change of the narrower counter also moves and announces 'user'.
    if (userDataCounter(input.scope)) keys.push('user:global', `user:${input.tenantId}`)
    return [this.connectionVersion, ...keys.map(key => this.versions.get(key) ?? 0)].join(':')
  }

  async get(input: Input, fresh = false): Promise<string> {
    // Actors and databases remain separate even when a tenant's epoch is shared.
    const key = JSON.stringify([input.tenantId, input.actorKey,
      userDataCounter(input.scope) ?? 'config'])
    let entries = this.entries.get(input.database)
    if (!entries) this.entries.set(input.database, entries = new Map())
    const token = this.token(input)
    const cached = entries.get(key)
    if (!fresh && this.connected && cached?.token === token &&
        (cached.snapshot.validUntil === null || this.now() < cached.snapshot.validUntil)) {
      return cached.snapshot.revision
    }
    let pending = this.pending.get(input.database)
    if (!pending) this.pending.set(input.database, pending = new Map())
    // A different invalidation generation must not join an older in-flight snapshot.
    const pendingKey = `${key}:${token}`
    const previous = fresh ? undefined : pending.get(pendingKey)
    if (previous) return previous
    const startedConnected = this.connected
    const read = this.read(input).then(snapshot => {
      const current = entries!.get(key)
      const older = current?.snapshot.epochs && snapshot.epochs &&
        snapshot.epochs.some((value, index) => BigInt(value) < BigInt(current.snapshot.epochs![index] ?? '0'))
      if (startedConnected && this.connected && token === this.token(input) && !older &&
          (snapshot.validUntil === null || this.now() < snapshot.validUntil)) {
        // Bounded revision metadata; eviction only forces an authoritative PK read.
        while (entries!.size >= 256) entries!.delete(entries!.keys().next().value!)
        entries!.set(key, { token, snapshot })
      }
      // Persisted capability snapshots share this value across processes and restarts.
      // Transport generations fence local metadata only; they are not source versions.
      return snapshot.revision
    }).catch(error => {
      entries!.delete(key)
      // An authoritative-read failure also fences older in-flight snapshots.
      this.invalidate(input.tenantId, 'config')
      if (userDataCounter(input.scope)) this.invalidate(input.tenantId, 'user')
      throw error
    }).finally(() => { if (pending!.get(pendingKey) === read) pending!.delete(pendingKey) })
    if (!fresh) pending.set(pendingKey, read)
    return read
  }
}
