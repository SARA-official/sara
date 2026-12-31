import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface MetricsCountBucket {
  key: string
  count: number
}

export interface MetricsValueBucket {
  metric_key: string
  metric_value: number
}

export interface TableMetric {
  table_name: string
  scope: 'tenant' | 'global'
  row_count: number
  latest_created_at: string | null
  latest_updated_at: string | null
}

export interface DashboardMetricsResponse {
  generated_at: string
  tenant_id: string
  query: {
    include_global: boolean
    include_table_metrics: boolean
    window_days: number
  }
  database: {
    table_metrics_collected: boolean
    size_bytes: number
    discovered_tables: number
    included_tables: number
    tenant_scoped_tables: number
    global_tables: number
    total_rows: number
  }
  table_metrics: TableMetric[]
  logs: {
    audit_activity: {
      available: boolean
      total: number
      last_24h: number
      latest_created_at: string | null
      by_action: MetricsCountBucket[]
      by_status: MetricsCountBucket[]
    }
    audit_revisions: {
      available: boolean
      total: number
      last_24h: number
      latest_created_at: string | null
      by_op: MetricsCountBucket[]
    }
    interaction_session: {
      available: boolean
      total: number
      open_sessions: number
    }
    interaction_event: {
      available: boolean
      total: number
      last_24h: number
      distinct_trace_count: number
      distinct_session_count: number
      latest_created_at: string | null
      by_event_type: MetricsCountBucket[]
      by_actor_type: MetricsCountBucket[]
    }
    interaction_debug: {
      available: boolean
      total: number
      last_24h: number
      latest_created_at: string | null
      by_debug_type: MetricsCountBucket[]
    }
    telemetry_daily: {
      available: boolean
      window_days: number
      rows: Array<{
        day: string
        metric_key: string
        metric_value: number
      }>
      totals_by_metric_key: MetricsValueBucket[]
    }
  }
}

export async function getDashboardMetrics(params?: {
  includeGlobal?: boolean
  includeTableMetrics?: boolean
  windowDays?: number
}): Promise<DashboardMetricsResponse> {
  const query = new URLSearchParams()
  if (typeof params?.includeGlobal === 'boolean') {
    query.set('include_global', String(params.includeGlobal))
  }
  if (typeof params?.windowDays === 'number') {
    query.set('window_days', String(params.windowDays))
  }
  if (typeof params?.includeTableMetrics === 'boolean') {
    query.set('include_table_metrics', String(params.includeTableMetrics))
  }

  const queryString = query.toString()
  const url = `${getApiBaseUrl()}/api/dashboard/metrics${queryString ? `?${queryString}` : ''}`
  const response = await fetch(url, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    const fallbackMessage = `Failed to load dashboard metrics: ${response.status}`
    try {
      const errorBody = (await response.json()) as { error?: string; message?: string }
      throw new Error(errorBody.error || errorBody.message || fallbackMessage)
    } catch {
      throw new Error(fallbackMessage)
    }
  }

  return (await response.json()) as DashboardMetricsResponse
}
