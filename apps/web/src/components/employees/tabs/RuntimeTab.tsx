'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'

import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  CodeBlock,
  Field,
  Input,
  Label,
  PanelCard,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@/design-system'
import styles from '../employees.module.css'
import { authFetch } from '@/lib/auth-utils'

type RuntimePreviewResponse = {
  resolved: {
    system_core_prompt: string
    user_overlay_prompt: string | null
    hat_prompt_injection: string | null
    hat_agent_overlay: string | null
    final_prompt: string
  }
  injection_hash: string
  effective_policy_id: string | null
  effective_model_config_id: string | null
}

type UserOverrideState = {
  enabled: boolean
  display_name_override: string | null
  avatar_override: string | null
  overlay_prompt_fragment: string | null
  model_config_override_id: string | null
  policy_override_id: string | null
}

type HatOverlayState = {
  enabled: boolean
  overlay_prompt_fragment: string | null
}

type PolicyOption = { id: string; name: string }
type ModelOption = { id: string; name: string; provider?: string }
type ToolCatalogOption = {
  tool_key: string
  display_name: string
  description?: string | null
  category?: string | null
  risk_level?: string | null
}

type CapabilitiesPayload = {
  allowed?: unknown
  allowed_tools?: unknown
  [key: string]: unknown
}

const EMPTY_OVERRIDE: UserOverrideState = {
  enabled: true,
  display_name_override: null,
  avatar_override: null,
  overlay_prompt_fragment: null,
  model_config_override_id: null,
  policy_override_id: null,
}

// Ported verbatim from the same editor in apps/web/src/app/ai-employees/page.tsx:
// `allowed`/`allowed_tools` are the two keys the runtime actually reads off an
// agent's `capabilities` JSON to determine tool access, so the tool-picker
// checkboxes and the raw JSON textarea below must stay in sync through these
// same pure functions.
function normalizeToolKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const tools = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
  return Array.from(new Set(tools)).sort((a, b) => a.localeCompare(b))
}

function parseCapabilitiesJson(raw: string): CapabilitiesPayload | null {
  if (!raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as CapabilitiesPayload
  } catch {
    return null
  }
}

function extractSelectedTools(raw: string): string[] {
  const parsed = parseCapabilitiesJson(raw)
  if (!parsed) return []
  const merged = [...normalizeToolKeys(parsed.allowed), ...normalizeToolKeys(parsed.allowed_tools)]
  return Array.from(new Set(merged)).sort((a, b) => a.localeCompare(b))
}

function withSelectedTools(raw: string, toolKeys: string[]): string {
  const parsed = parseCapabilitiesJson(raw) ?? {}
  const normalized = Array.from(new Set(toolKeys.map((tool) => tool.trim()).filter(Boolean))).sort(
    (a, b) => a.localeCompare(b)
  )
  if (normalized.length > 0) {
    parsed.allowed = normalized
    parsed.allowed_tools = normalized
  } else {
    delete parsed.allowed
    delete parsed.allowed_tools
  }
  return Object.keys(parsed).length > 0 ? JSON.stringify(parsed, null, 2) : ''
}

function toggleSelectedTool(raw: string, toolKey: string): string {
  const current = extractSelectedTools(raw)
  const next = current.includes(toolKey)
    ? current.filter((item) => item !== toolKey)
    : [...current, toolKey]
  return withSelectedTools(raw, next)
}

function toolRiskTone(riskLevel?: string | null): 'danger' | 'warning' | 'success' {
  switch (riskLevel) {
    case 'destructive':
      return 'danger'
    case 'mutation':
      return 'warning'
    default:
      return 'success'
  }
}

interface RuntimeTabProps {
  agent: {
    id: string
    hat_id?: string | null
    capabilities?: Record<string, unknown> | null
  }
}

type PreviewPane = 'core' | 'user' | 'hat' | 'hat-agent' | 'final'

const ACTIVE_HAT_KEY = 'sara_active_hat_id'

export function RuntimeTab({ agent }: RuntimeTabProps) {
  const t = useTranslations('settings.employeeRuntime')
  const [activeHatId, setActiveHatId] = useState<string | null>(null)
  const [preview, setPreview] = useState<RuntimePreviewResponse | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pane, setPane] = useState<PreviewPane>('final')
  const [override, setOverride] = useState<UserOverrideState>(EMPTY_OVERRIDE)
  const [policies, setPolicies] = useState<PolicyOption[]>([])
  const [models, setModels] = useState<ModelOption[]>([])
  const [hatOverlay, setHatOverlay] = useState<HatOverlayState | null>(null)
  const [isSavingHatOverlay, setIsSavingHatOverlay] = useState(false)
  const [hatOverlayError, setHatOverlayError] = useState<string | null>(null)
  const [capabilitiesJson, setCapabilitiesJson] = useState(() =>
    JSON.stringify(agent.capabilities || {}, null, 2)
  )
  const [toolCatalog, setToolCatalog] = useState<ToolCatalogOption[]>([])
  const [toolCatalogError, setToolCatalogError] = useState<string | null>(null)
  const [toolFilter, setToolFilter] = useState('')
  const [isSavingCapabilities, setIsSavingCapabilities] = useState(false)
  const [capabilitiesError, setCapabilitiesError] = useState<string | null>(null)

  useEffect(() => {
    const value = localStorage.getItem(ACTIVE_HAT_KEY)
    setActiveHatId(value)
  }, [])

  const loadOverride = async () => {
    try {
      const response = await authFetch(`/api/employees/${agent.id}/override`, {
        cache: 'no-store',
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || !payload) {
        throw new Error('Failed to load overrides')
      }
      setOverride({ ...EMPTY_OVERRIDE, ...payload })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load overrides')
    }
  }

  useEffect(() => {
    void loadOverride()
  }, [agent.id])

  useEffect(() => {
    const loadOptions = async () => {
      try {
        const response = await authFetch('/api/policies', { cache: 'no-store' })
        const payload = await response.json().catch(() => null)
        if (response.ok && Array.isArray(payload)) {
          setPolicies(
            payload
              .filter((row: any) => row && typeof row.id === 'string')
              .map((row: any) => ({ id: row.id, name: row.name || row.id }))
          )
        }
      } catch {
        setPolicies([])
      }
      try {
        const response = await authFetch('/api/user/available-models', { cache: 'no-store' })
        const payload = await response.json().catch(() => null)
        if (response.ok && Array.isArray(payload?.data)) {
          setModels(
            payload.data
              .filter((row: any) => row && typeof row.id === 'string')
              .map((row: any) => ({
                id: row.id,
                name: row.name || row.id,
                provider: row.provider_name || row.provider_type || row.provider,
              }))
          )
        }
      } catch {
        setModels([])
      }
    }
    void loadOptions()
  }, [])

  useEffect(() => {
    const loadToolCatalog = async () => {
      setToolCatalogError(null)
      try {
        const response = await authFetch('/api/tools/catalog', { cache: 'no-store' })
        const payload = await response.json().catch(() => null)
        if (!response.ok || !Array.isArray(payload?.tools)) {
          throw new Error(payload?.error || 'Failed to load tool catalog')
        }
        setToolCatalog(
          payload.tools
            .filter((row: any) => row && typeof row.tool_key === 'string')
            .map((row: any) => ({
              tool_key: row.tool_key,
              display_name: row.display_name || row.tool_key,
              description: row.description || null,
              category: row.category || null,
              risk_level: row.risk_level || null,
            }))
        )
      } catch (err) {
        setToolCatalog([])
        setToolCatalogError(err instanceof Error ? err.message : 'Failed to load tool catalog')
      }
    }
    void loadToolCatalog()
  }, [])

  const selectedTools = useMemo(() => extractSelectedTools(capabilitiesJson), [capabilitiesJson])
  const filteredTools = useMemo(() => {
    const term = toolFilter.trim().toLowerCase()
    if (!term) return toolCatalog
    return toolCatalog.filter(
      (tool) =>
        tool.tool_key.toLowerCase().includes(term) ||
        tool.display_name.toLowerCase().includes(term) ||
        (tool.category || '').toLowerCase().includes(term)
    )
  }, [toolCatalog, toolFilter])

  const loadHatOverlay = async (hatId: string | null) => {
    if (!hatId) {
      setHatOverlay(null)
      return
    }
    try {
      const response = await authFetch(
        `/api/employees/${agent.id}/hat-overlay?hatId=${encodeURIComponent(hatId)}`,
        { cache: 'no-store' }
      )
      const payload = await response.json().catch(() => null)
      if (!response.ok || !payload) throw new Error('Failed to load hat overlay')
      setHatOverlay(payload)
    } catch {
      setHatOverlay(null)
    }
  }

  useEffect(() => {
    void loadHatOverlay(activeHatId)
  }, [agent.id, activeHatId])

  const fetchPreview = async () => {
    setIsLoading(true)
    setError(null)
    try {
      const query = activeHatId ? `?hatId=${encodeURIComponent(activeHatId)}` : ''
      const response = await authFetch(`/api/employees/${agent.id}/resolved${query}`, {
        cache: 'no-store',
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(
          payload?.error?.message || payload?.error || 'Failed to load runtime preview'
        )
      }
      setPreview(payload)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load runtime preview')
    } finally {
      setIsLoading(false)
    }
  }

  useEffect(() => {
    void fetchPreview()
  }, [agent.id, activeHatId])

  const saveOverride = async () => {
    setIsSaving(true)
    setError(null)
    try {
      const response = await authFetch(`/api/employees/${agent.id}/override`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          enabled: override.enabled,
          display_name_override: override.display_name_override?.trim() || null,
          avatar_override: override.avatar_override?.trim() || null,
          overlay_prompt_fragment: override.overlay_prompt_fragment?.trim() || null,
          model_config_override_id: override.model_config_override_id || null,
          policy_override_id: override.policy_override_id || null,
        }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.error || 'Failed to save override')
      }
      await fetchPreview()
      await loadOverride()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save override')
    } finally {
      setIsSaving(false)
    }
  }

  const saveHatOverlay = async () => {
    if (!activeHatId || !hatOverlay) return
    setIsSavingHatOverlay(true)
    setHatOverlayError(null)
    try {
      const response = await authFetch(
        `/api/employees/${agent.id}/hat-overlay?hatId=${encodeURIComponent(activeHatId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: hatOverlay.enabled,
            overlay_prompt_fragment: hatOverlay.overlay_prompt_fragment?.trim() || null,
          }),
        }
      )
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.error || 'Failed to save hat overlay')
      }
      await fetchPreview()
      await loadHatOverlay(activeHatId)
    } catch (err) {
      setHatOverlayError(err instanceof Error ? err.message : 'Failed to save hat overlay')
    } finally {
      setIsSavingHatOverlay(false)
    }
  }

  const saveCapabilities = async () => {
    setCapabilitiesError(null)
    let capabilities: Record<string, unknown> | undefined
    try {
      capabilities = capabilitiesJson.trim()
        ? (JSON.parse(capabilitiesJson) as Record<string, unknown>)
        : {}
    } catch {
      setCapabilitiesError('Capabilities JSON is invalid')
      return
    }
    setIsSavingCapabilities(true)
    try {
      const response = await authFetch(`/api/employees/${agent.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capabilities }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.error || 'Failed to save capabilities')
      }
      await fetchPreview()
    } catch (err) {
      setCapabilitiesError(err instanceof Error ? err.message : 'Failed to save capabilities')
    } finally {
      setIsSavingCapabilities(false)
    }
  }

  const previewText =
    pane === 'core'
      ? preview?.resolved.system_core_prompt
      : pane === 'user'
        ? preview?.resolved.user_overlay_prompt || '(No user overlay)'
        : pane === 'hat'
          ? preview?.resolved.hat_prompt_injection || '(No hat injection)'
          : pane === 'hat-agent'
            ? preview?.resolved.hat_agent_overlay || '(No hat-agent overlay)'
            : preview?.resolved.final_prompt

  return (
    <div className="space-y-6">
      {error && <Alert tone="danger" icon="status.error" description={error} />}

      <PanelCard
        as="h3"
        size="lg"
        title="Active hat context"
        actions={
          <Button variant="neutral" size="sm" onClick={() => fetchPreview()} loading={isLoading}>
            Refresh preview
          </Button>
        }
      >
        <div className="space-y-2 text-sm">
          <p>
            <span className="font-medium">Active Hat:</span>{' '}
            {activeHatId ? (
              <Link
                href={`/hats/${activeHatId}`}
                className="text-sara-color-text-link hover:underline"
              >
                {activeHatId}
              </Link>
            ) : (
              'Unassigned'
            )}
          </p>
          <p>
            <span className="font-medium">Injection Hash:</span>{' '}
            <span className="break-all font-mono text-xs">{preview?.injection_hash || '-'}</span>
          </p>
          <p>
            <span className="font-medium">Effective Policy:</span>{' '}
            {preview?.effective_policy_id || 'default'}
          </p>
          <p>
            <span className="font-medium">Effective Model Config:</span>{' '}
            {preview?.effective_model_config_id || 'default'}
          </p>
        </div>
      </PanelCard>

      <PanelCard as="h3" size="lg" title="User overrides" description={t('overlayNotEffective')}>
        <div className="space-y-3">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              flush
              size="sm"
              checked={override.enabled}
              onCheckedChange={(checked) => setOverride({ ...override, enabled: checked === true })}
            />
            Enabled
          </label>
          <Field label="Display name override">
            <Input
              id="display_name_override"
              value={override.display_name_override || ''}
              onChange={(e) => setOverride({ ...override, display_name_override: e.target.value })}
              placeholder="Optional display name override"
            />
          </Field>
          <Field label="Avatar Override (URL)">
            <Input
              id="avatar_override"
              value={override.avatar_override || ''}
              onChange={(e) => setOverride({ ...override, avatar_override: e.target.value })}
              placeholder="Optional avatar URL override"
            />
          </Field>
          <div className="grid gap-1">
            <Label htmlFor="model_config_override_id">Model override</Label>
            <Select
              value={override.model_config_override_id || '__none__'}
              onValueChange={(value) =>
                setOverride({
                  ...override,
                  model_config_override_id: (value === '__none__' ? '' : value) || null,
                })
              }
            >
              <SelectTrigger fill id="model_config_override_id">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">Use policy/default model</SelectItem>
                {models.map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    {model.name}
                    {model.provider ? ` (${model.provider})` : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="policy_override_id">Policy override</Label>
            <Select
              value={override.policy_override_id || '__none__'}
              onValueChange={(value) =>
                setOverride({
                  ...override,
                  policy_override_id: (value === '__none__' ? '' : value) || null,
                })
              }
            >
              <SelectTrigger fill id="policy_override_id">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">Use the agent's assigned policy</SelectItem>
                {policies.map((policy) => (
                  <SelectItem key={policy.id} value={policy.id}>
                    {policy.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Field label="Overlay prompt fragment">
            <Textarea
              id="overlay_prompt_fragment"
              value={override.overlay_prompt_fragment || ''}
              onChange={(e) =>
                setOverride({ ...override, overlay_prompt_fragment: e.target.value })
              }
              rows={5}
              placeholder="Optional user-level prompt additive fragment"
            />
          </Field>
          <Button size="sm" onClick={saveOverride} loading={isSaving}>
            Save Overrides
          </Button>
        </div>
      </PanelCard>

      {activeHatId ? (
        <PanelCard as="h3" size="lg" title="Hat overlay" description={t('overlayNotEffective')}>
          <p className={styles.quiet}>
            An additive prompt fragment layered on top of this agent when the active Hat is{' '}
            <span className="font-mono text-xs">{activeHatId}</span>.
          </p>
          {hatOverlayError && (
            <Alert tone="danger" icon="status.error" description={hatOverlayError} />
          )}
          {hatOverlay ? (
            <div className="space-y-3">
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  flush
                  size="sm"
                  checked={hatOverlay.enabled}
                  onCheckedChange={(checked) =>
                    setHatOverlay({ ...hatOverlay, enabled: checked === true })
                  }
                />
                Enabled
              </label>
              <Field label="Overlay prompt fragment">
                <Textarea
                  id="hat_overlay_prompt_fragment"
                  value={hatOverlay.overlay_prompt_fragment || ''}
                  onChange={(e) =>
                    setHatOverlay({ ...hatOverlay, overlay_prompt_fragment: e.target.value })
                  }
                  rows={4}
                  placeholder="Optional hat-scoped prompt additive fragment"
                />
              </Field>
              <Button size="sm" onClick={saveHatOverlay} loading={isSavingHatOverlay}>
                Save Hat Overlay
              </Button>
            </div>
          ) : (
            <p className="text-sm text-sara-color-text-secondary">
              No hat overlay is set for this hat.
            </p>
          )}
        </PanelCard>
      ) : null}

      <PanelCard
        as="h3"
        size="lg"
        title="Capabilities"
        description="Which tools this agent may use, and any other capability flags, stored as raw JSON on the agent record."
      >
        {capabilitiesError && (
          <Alert tone="danger" icon="status.error" description={capabilitiesError} />
        )}
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="tool_filter">Allowed tools</Label>
            <Input
              id="tool_filter"
              value={toolFilter}
              onChange={(e) => setToolFilter(e.target.value)}
              placeholder="Filter tools by key, name, or category"
            />
            <Card size="xs" className={styles.scrollList}>
              {filteredTools.map((tool) => (
                <label key={tool.tool_key} className={styles.optionRow}>
                  <Checkbox
                    flush
                    size="sm"
                    checked={selectedTools.includes(tool.tool_key)}
                    onCheckedChange={() =>
                      setCapabilitiesJson((prev) => toggleSelectedTool(prev, tool.tool_key))
                    }
                  />
                  <span className="min-w-0">
                    <span className="flex flex-wrap items-center gap-1">
                      <span className="text-xs font-medium text-sara-color-text-primary">
                        {tool.display_name}
                      </span>
                      <Badge size="xs" tone={toolRiskTone(tool.risk_level)}>
                        {tool.risk_level || 'read_only'}
                      </Badge>
                    </span>
                    <span className="block text-xs text-sara-color-text-secondary">
                      {tool.tool_key}
                    </span>
                  </span>
                </label>
              ))}
              {!filteredTools.length ? (
                <p className="px-1 py-2 text-xs text-sara-color-text-secondary">
                  No tools match this filter.
                </p>
              ) : null}
            </Card>
            <p className="text-xs text-sara-color-text-secondary">
              {selectedTools.length} selected. Saved in capabilities as `allowed` and
              `allowed_tools`.
            </p>
            {toolCatalogError ? (
              <p className="text-xs text-sara-color-status-danger-text">{toolCatalogError}</p>
            ) : null}
          </div>
          <Field label="Capabilities JSON">
            <Textarea
              id="capabilities_json"
              typography="code"
              rows={6}
              value={capabilitiesJson}
              onChange={(e) => setCapabilitiesJson(e.target.value)}
            />
          </Field>
          <Button size="sm" onClick={saveCapabilities} loading={isSavingCapabilities}>
            Save Capabilities
          </Button>
        </div>
      </PanelCard>

      <PanelCard as="h3" size="lg" title="Resolved prompt preview">
        <SegmentedControl
          label="Resolved prompt preview"
          className="self-start"
          size="sm"
          value={pane}
          onValueChange={(value) => setPane(value as PreviewPane)}
          options={(['core', 'user', 'hat', 'hat-agent', 'final'] as PreviewPane[]).map((item) => ({
            value: item,
            label: item,
          }))}
        />
        <CodeBlock label="Resolved prompt preview" maxHeight="md" wrap>
          {previewText || '(No preview)'}
        </CodeBlock>
      </PanelCard>
    </div>
  )
}
