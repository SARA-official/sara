// Validate the local release and current activation. Keep thread identity in binding.ts and job IDs in delivery.ts.
import { z } from 'zod'

export const chatQueues = Object.freeze({
  stable: 'queue.demo.ai_employee.chat',
  hot: 'queue.demo.hot.ai_employee.chat',
} as const)

export type ChatTrack = keyof typeof chatQueues
export const generation = z.number().int().positive()
export const track = z.enum(['stable', 'hot'])

const deployment = z.strictObject({
  runtimeEnvironment: z.literal('demo'),
  track,
  generation,
  releaseSha: z.string().regex(/^[0-9a-f]{40}$/),
  acceptsLegacyJobs: z.boolean(),
  admission: z.enum(['open', 'draining']),
})

export type ChatDeployment = Readonly<z.infer<typeof deployment>>

export class ChatOwnershipError extends Error {
  constructor(readonly code:
    | 'INVALID_DEPLOYMENT' | 'STALE_DEPLOYMENT' | 'ADMISSION_CLOSED'
    | 'INVALID_BINDING' | 'WRONG_TRACK' | 'STALE_GENERATION'
    | 'INVALID_DELIVERY' | 'LEGACY_JOB_DENIED'
  ) {
    super(code)
    this.name = 'ChatOwnershipError'
  }
}

export function validateChatDeployment(value: unknown): ChatDeployment {
  const result = deployment.safeParse(value)
  if (!result.success || (result.data.track === 'hot' && result.data.acceptsLegacyJobs)) {
    throw new ChatOwnershipError('INVALID_DEPLOYMENT')
  }
  return Object.freeze(result.data)
}

// Captured process identity and the current authoritative record are independent inputs.
// Draining closes new admissions immediately. Retiring a generation removes its active record.
export interface ChatAuthority {
  readonly local: ChatDeployment
  readonly active: ChatDeployment
}

export function currentDeployment(authority: ChatAuthority, admitting = false): ChatDeployment {
  const local = validateChatDeployment(authority.local)
  const active = validateChatDeployment(authority.active)
  if (local.track !== active.track || local.generation !== active.generation ||
      local.releaseSha !== active.releaseSha) throw new ChatOwnershipError('STALE_DEPLOYMENT')
  if (admitting && (active.admission !== 'open' || local.admission !== 'open')) {
    throw new ChatOwnershipError('ADMISSION_CLOSED')
  }
  return active
}
