import { createHash, randomBytes } from 'node:crypto'

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const TOKEN_PREFIX = 'sara:review-center:atomic-unit-action:v1:'

export interface AtomicUnitReviewActionTokenStore {
  issue(serializedPayload: string, ttlSeconds: number): Promise<string>
  read(token: string): Promise<string | null>
  revoke(token: string): Promise<void>
}

export interface AtomicUnitReviewRedisClient {
  set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    condition: 'NX'
  ): Promise<'OK' | null>
  get(key: string): Promise<string | null>
  del(key: string): Promise<number>
}

export class RedisAtomicUnitReviewActionTokenStore implements AtomicUnitReviewActionTokenStore {
  constructor(private readonly redis: AtomicUnitReviewRedisClient) {}

  async issue(serializedPayload: string, ttlSeconds: number): Promise<string> {
    assertPayload(serializedPayload, ttlSeconds)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = randomBytes(32).toString('base64url')
      const stored = await this.redis.set(
        tokenKey(token),
        serializedPayload,
        'EX',
        ttlSeconds,
        'NX'
      )
      if (stored === 'OK') return token
    }
    throw new Error('Atomic Unit review action token allocation failed.')
  }

  async read(token: string): Promise<string | null> {
    if (!TOKEN_PATTERN.test(token)) return null
    return this.redis.get(tokenKey(token))
  }

  async revoke(token: string): Promise<void> {
    if (!TOKEN_PATTERN.test(token)) return
    await this.redis.del(tokenKey(token))
  }
}

export class InMemoryAtomicUnitReviewActionTokenStore implements AtomicUnitReviewActionTokenStore {
  private readonly records = new Map<string, { payload: string; expiresAt: number }>()

  constructor(private readonly now: () => Date = () => new Date()) {}

  async issue(serializedPayload: string, ttlSeconds: number): Promise<string> {
    assertPayload(serializedPayload, ttlSeconds)
    const token = randomBytes(32).toString('base64url')
    this.records.set(tokenKey(token), {
      payload: serializedPayload,
      expiresAt: this.now().getTime() + ttlSeconds * 1_000,
    })
    return token
  }

  async read(token: string): Promise<string | null> {
    if (!TOKEN_PATTERN.test(token)) return null
    const key = tokenKey(token)
    const record = this.records.get(key)
    if (!record) return null
    if (record.expiresAt <= this.now().getTime()) {
      this.records.delete(key)
      return null
    }
    return record.payload
  }

  async revoke(token: string): Promise<void> {
    if (TOKEN_PATTERN.test(token)) this.records.delete(tokenKey(token))
  }
}

function tokenKey(token: string): string {
  return `${TOKEN_PREFIX}${createHash('sha256').update(token).digest('hex')}`
}

function assertPayload(serializedPayload: string, ttlSeconds: number): void {
  if (!serializedPayload || Buffer.byteLength(serializedPayload, 'utf8') > 64 * 1024) {
    throw new RangeError(
      'Atomic Unit review action token payload must be between 1 and 65536 bytes.'
    )
  }
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 600) {
    throw new RangeError('Atomic Unit review action token TTL must be between 30 and 600 seconds.')
  }
}
