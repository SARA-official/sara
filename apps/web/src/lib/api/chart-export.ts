import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface ChartExportOptions {
  format: 'svg' | 'png'
  width: number
  aspect: '16:9' | '4:3' | '1:1' | '3:4' | 'auto'
  scale: 1 | 2 | 3
  theme: 'neutral' | 'light' | 'dark' | 'presentation'
  include: {
    title: boolean
    subtitle: boolean
    legend: boolean
    axes: boolean
    value_labels: boolean
    source_note: boolean
  }
}
export type ChartExportPatch = Partial<Omit<ChartExportOptions, 'include'>> & {
  include?: Partial<ChartExportOptions['include']>
}
export interface ChartExportSettings {
  system: ChartExportOptions
  workspace: ChartExportPatch | null
  user: ChartExportPatch | null
  effective: ChartExportOptions
}
async function request(path: string, init?: RequestInit) {
  const headers = new Headers(await getAuthHeaders())
  if (init?.body) headers.set('Content-Type', 'application/json')
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const message =
      typeof body?.error === 'string'
        ? body.error
        : (body?.error?.message ??
          body?.message ??
          `${response.status} ${response.statusText}`)
    throw new Error(message)
  }
  return response
}
export const chartExportApi = {
  async getSettings(): Promise<ChartExportSettings> {
    return (await request('/api/settings/chart-export')).json()
  },
  async saveSettings(
    scope: 'workspace' | 'user',
    options: ChartExportPatch | null,
  ): Promise<ChartExportSettings> {
    return (
      await request(`/api/settings/chart-export?scope=${scope}`, {
        method: 'PUT',
        body: JSON.stringify(options),
      })
    ).json()
  },
  async download(
    artifactId: string,
    options: ChartExportOptions,
  ): Promise<void> {
    const response = await request(
      `/api/artifacts/${encodeURIComponent(artifactId)}/chart-export`,
      { method: 'POST', body: JSON.stringify(options) },
    )
    const url = URL.createObjectURL(await response.blob())
    const attachment = response.headers.get('Content-Disposition')
    const filename =
      attachment?.match(/filename="([^"/\\]+)"/u)?.[1] ??
      `chart.${options.format}`
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    URL.revokeObjectURL(url)
  },
}
