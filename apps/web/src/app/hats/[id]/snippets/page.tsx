'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'
import { useEffect, useMemo, useState } from 'react'

import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import {
  Alert,
  Badge,
  Button,
  ListRow,
  PageHeader,
  PanelCard,
  SectionHeading,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
} from '@/design-system'
import hatStyles from '@/components/hats/hats.module.css'
import styles from './snippets.module.css'
import { getCurrentTenantId } from '@/lib/api/current-tenant'

type SnippetCandidate = {
  id: string
  snippet_type: string
  title: string
  content_text: string
  confidence: number
  status: string
  mapping_suggestions_json: Array<string | { field_key?: string; weight?: number }>
  source_refs_json: Array<{ url?: string }>
  score_breakdown_json: Array<{ rule?: string; delta?: number; reason?: string }>
  latest_decision?: {
    decision: string
    decision_notes?: string | null
    edited_value_json?: Record<string, unknown> | null
  } | null
  latest_applied?: {
    applied_field_key: string
    applied_value_json: Record<string, unknown>
  } | null
}

export default function HatSnippetsPage() {
  const params = useParams<{ id: string }>()
  const hatId = params?.id || ''
  const [tenantId, setTenantId] = useState<string | null>(null)
  const [items, setItems] = useState<SnippetCandidate[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [applyFieldKey, setApplyFieldKey] = useState<string>('mandate.sources.urls')

  const selected = useMemo(
    () => items.find((row) => row.id === selectedId) || null,
    [items, selectedId]
  )
  const selectedMappingSuggestions = useMemo(() => {
    if (!selected) return [] as Array<{ field_key: string; weight: number }>
    const seen = new Set<string>()
    const normalized: Array<{ field_key: string; weight: number }> = []
    for (const entry of selected.mapping_suggestions_json || []) {
      const fieldKey =
        typeof entry === 'string'
          ? entry
          : typeof entry?.field_key === 'string'
            ? entry.field_key
            : ''
      if (!fieldKey || seen.has(fieldKey)) continue
      seen.add(fieldKey)
      const weight =
        typeof entry === 'object' && entry && typeof entry.weight === 'number' ? entry.weight : 0
      normalized.push({ field_key: fieldKey, weight })
    }
    return normalized
  }, [selected])

  useEffect(() => {
    const resolveTenant = async () => {
      try {
        const id = await getCurrentTenantId()
        setTenantId(id)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to resolve tenant')
      }
    }
    resolveTenant()
  }, [])

  useEffect(() => {
    if (!tenantId || !hatId) return
    void loadCandidates()
  }, [tenantId, hatId])

  async function loadCandidates() {
    if (!tenantId || !hatId) return
    setLoading(true)
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/snippets/candidates?tenant_id=${encodeURIComponent(tenantId)}&page=1&page_size=100`,
        { headers }
      )
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}))
        throw new Error(payload?.error?.message || 'Failed to load snippet candidates')
      }
      const payload = await response.json()
      const rows = Array.isArray(payload?.items) ? payload.items : []
      setItems(rows)
      if (rows.length > 0 && !selectedId) setSelectedId(rows[0].id)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load snippet candidates')
    } finally {
      setLoading(false)
    }
  }

  async function decide(candidateId: string, decision: 'approve' | 'reject' | 'defer' | 'reset') {
    if (!tenantId) return
    setError(null)
    setSuccess(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/snippets/${candidateId}/decision`,
        {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ tenant_id: tenantId, decision }),
        }
      )
      if (!response.ok) throw new Error('Failed to save decision')
      setSuccess(`Decision saved: ${decision}`)
      await loadCandidates()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save decision')
    }
  }

  async function applySelected() {
    if (!tenantId || !selected) return
    setError(null)
    setSuccess(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/hats/${hatId}/snippets/${selected.id}/apply`,
        {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tenant_id: tenantId,
            field_key: applyFieldKey,
          }),
        }
      )
      if (!response.ok) throw new Error('Failed to apply snippet')
      setSuccess('Snippet applied to hat mandate')
      await loadCandidates()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply snippet')
    }
  }

  const applyFieldOptions = selectedMappingSuggestions.map((entry) => ({
    value: entry.field_key,
    label: entry.weight > 0 ? `${entry.field_key} (${entry.weight})` : entry.field_key,
  }))
  if (!applyFieldOptions.some((option) => option.value === 'mandate.sources.urls')) {
    applyFieldOptions.push({ value: 'mandate.sources.urls', label: 'mandate.sources.urls' })
  }

  return (
    <div className={hatStyles.page}>
      <div>
        <Button
          asChild
          variant="ghost"
          appearance="link"
          size="xs"
          flush
          leadingIcon="navigation.back"
        >
          <Link href={`/hats/${hatId}`}>Back to Hat</Link>
        </Button>
      </div>

      <PageHeader
        title="Snippet Review"
        description="Human-in-the-loop review and apply for onboarding snippets."
        actions={
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            loading={loading}
            onClick={() => void loadCandidates()}
          >
            Refresh
          </Button>
        }
      />

      {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}
      {success ? <Alert tone="success" icon="status.success" description={success} /> : null}

      <div className={styles.split}>
        <PanelCard flush title="Candidates" aside={items.length}>
          {items.map((row) => (
            <ListRow
              key={row.id}
              selected={selectedId === row.id}
              onClick={() => setSelectedId(row.id)}
              title={row.title}
              trailing={
                <Badge size="xs" icon={false}>
                  {row.status}
                </Badge>
              }
              meta={`${row.snippet_type} · confidence ${row.confidence}`}
            />
          ))}
          {!items.length && loading ? (
            <div className={styles.inset} aria-busy="true">
              <Skeleton size="md" />
              <Skeleton size="md" />
              <Skeleton size="md" />
            </div>
          ) : null}
          {!items.length && !loading ? (
            <div className={styles.inset}>
              <StateNotice kind="empty" message="No snippet candidates yet." />
            </div>
          ) : null}
        </PanelCard>

        <PanelCard size="lg" title="Detail">
          {selected ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Badge size="xs" icon={false}>
                  {selected.snippet_type}
                </Badge>
                <Badge size="xs" icon={false}>
                  {selected.status}
                </Badge>
                <Badge size="xs" icon={false}>
                  confidence {selected.confidence}
                </Badge>
              </div>
              <div className="space-y-1">
                <h3 className={hatStyles.hatName}>{selected.title}</h3>
                <p className="whitespace-pre-wrap text-sm text-sara-color-text-secondary">
                  {selected.content_text}
                </p>
              </div>
              <div className="space-y-2">
                <SectionHeading as="h3" title="Score breakdown" />
                {(selected.score_breakdown_json || []).map((row, index) => (
                  <div key={index} className={hatStyles.facts}>
                    {row.rule || 'rule'}: {Number(row.delta || 0) >= 0 ? '+' : ''}
                    {row.delta ?? 0} {row.reason ? `· ${row.reason}` : ''}
                  </div>
                ))}
              </div>
              <div className="space-y-2">
                <SectionHeading as="h3" title="Sources" />
                {(selected.source_refs_json || []).map((row, index) => (
                  <div key={index} className={hatStyles.facts}>
                    <span className="break-all">{row.url || 'n/a'}</span>
                  </div>
                ))}
              </div>
              <div className="space-y-2">
                <SectionHeading as="h3" title="Decision" />
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon="action.approve"
                    onClick={() => void decide(selected.id, 'approve')}
                  >
                    Approve
                  </Button>
                  <Button
                    variant="neutral"
                    size="sm"
                    leadingIcon="action.reject"
                    onClick={() => void decide(selected.id, 'reject')}
                  >
                    Reject
                  </Button>
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => void decide(selected.id, 'defer')}
                  >
                    Defer
                  </Button>
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => void decide(selected.id, 'reset')}
                  >
                    Reset
                  </Button>
                </div>
              </div>
              <div className="space-y-2">
                <SectionHeading as="h3" title="Apply to mandate field" />
                <div className={styles.apply}>
                  <Select value={applyFieldKey} onValueChange={setApplyFieldKey}>
                    <SelectTrigger fill size="sm" aria-label="Apply to mandate field">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {applyFieldOptions.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button size="sm" onClick={applySelected}>
                    Apply
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <StateNotice kind="empty" message="Select a snippet candidate." />
          )}
        </PanelCard>
      </div>
    </div>
  )
}
