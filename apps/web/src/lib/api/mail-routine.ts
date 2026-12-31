import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export const MAIL_ROUTINE_EDITOR_LOCATION = '/automations?process=mail.routine'

export interface MailRoutineSettings {
  text: string
  enabled: boolean
  draft_target: 'work_results'
  updated_at: string | null
}
export interface MailRoutineSettingsResponse {
  settings: MailRoutineSettings
  revision: string
  editor_location: string
  legacy_triage: { status: 'legacy'; editor_location: string }
}
export class MailRoutineSettingsApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number
  ) {
    super(code)
    this.name = 'MailRoutineSettingsApiError'
  }
}
async function request(init?: RequestInit): Promise<MailRoutineSettingsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/users/settings/mail-routine`, {
    ...init,
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
    cache: 'no-store',
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const code =
      typeof payload?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(payload.code)
        ? payload.code
        : 'MAIL_ROUTINE_SETTINGS_UNAVAILABLE'
    throw new MailRoutineSettingsApiError(code, response.status)
  }
  const body = await response.json()
  if (
    !body ||
    typeof body.settings?.text !== 'string' ||
    typeof body.settings?.enabled !== 'boolean' ||
    body.settings.draft_target !== 'work_results' ||
    !/^[a-f0-9]{64}$/.test(body.revision) ||
    !(
      body.settings.updated_at === null ||
      (typeof body.settings.updated_at === 'string' &&
        Number.isFinite(Date.parse(body.settings.updated_at)))
    )
  ) {
    throw new MailRoutineSettingsApiError('MAIL_ROUTINE_SETTINGS_UNAVAILABLE', 502)
  }
  return body as MailRoutineSettingsResponse
}
export const mailRoutineSettingsApi = {
  get: () => request(),
  update: (
    expectedRevision: string,
    patch: Partial<Pick<MailRoutineSettings, 'text' | 'enabled' | 'draft_target'>>
  ) =>
    request({
      method: 'PATCH',
      body: JSON.stringify({ expected_revision: expectedRevision, ...patch }),
    }),
}
