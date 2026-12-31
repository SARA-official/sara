import 'server-only'

import { readActiveWorkspaceCookie } from './active-workspace'
import type { BriefingStartersResponse, InitialBriefingStarters } from './api/briefing'
import { runWithRequestDeadline } from './api/request-deadline'
import { getCoreApiBaseUrl, getServerAuthHeaders } from './server-core-api'

/** The same saved reader as the client; no refresh, model call or shared response cache. */
export async function readInitialBriefingStarters(): Promise<InitialBriefingStarters | null> {
  const started = Date.now()
  try {
    return await runWithRequestDeadline({ timeoutMessage: 'Saved chat starters could not be read.' }, async (deadline) => {
      const auth = await deadline.guard(getServerAuthHeaders())
      if (!auth.authorization) return null
      const hint = readActiveWorkspaceCookie(auth.cookie ?? '')
      const headers = hint ? { ...auth, 'X-SARA-Tenant-ID': hint.tenantId } : auth
      const base = getCoreApiBaseUrl()
      const [identityResponse, startersResponse] = await Promise.all([
        fetch(`${base}/api/me`, { headers, cache: 'no-store', signal: deadline.signal }),
        fetch(`${base}/api/briefing/starters`, { headers, cache: 'no-store', signal: deadline.signal }),
      ])
      if (!identityResponse.ok || !startersResponse.ok) return null
      const [identity, data] = await Promise.all([
        deadline.guard(identityResponse.json()), deadline.guard(startersResponse.json()),
      ])
      const actorId = identity?.user?.id
      const tenantId = identity?.current_tenant?.id
      if (typeof actorId !== 'string' || !actorId || typeof tenantId !== 'string' || !tenantId) return null
      if (hint && (hint.userId !== actorId || hint.tenantId !== tenantId)) return null
      if (!Array.isArray(data?.starters) || data.starters.length > 5 || !data.starters.every((item: unknown) => {
        const starter = item as Record<string, unknown> | null
        return starter && typeof starter.id === 'string' && typeof starter.text === 'string' && typeof starter.reason_kind === 'string'
      })) return null
      if (!['ready', 'pending', 'unavailable', 'stale'].includes(data?.starter_status?.state) ||
        !(data.starter_status.as_of === null || typeof data.starter_status.as_of === 'string')) return null
      const saved: BriefingStartersResponse = {
        starters: data.starters.map((item: { id: string; text: string; reason_kind: string; text_key?: unknown }) => ({
          id: item.id, text: item.text, reason_kind: item.reason_kind,
          ...(typeof item.text_key === 'string' ? { text_key: item.text_key } : {}),
        })),
        starter_status: { state: data.starter_status.state, as_of: data.starter_status.as_of },
      }
      return { actorId, tenantId, data: saved, serverReadMs: Date.now() - started }
    })
  } catch {
    // The existing authenticated client reader remains available when server auth/read fails.
    return null
  }
}
