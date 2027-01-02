'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Card,
  Field,
  Input,
  PanelCard,
  StatTile,
  StateNotice,
  Textarea,
  cn,
  type PrimitiveTone,
} from '@/design-system'
import {
  activateAutonomy,
  getApprovals,
  getAgents,
  getAutonomyRuns,
  getHats,
  getPolicies,
  getAutonomyProposals,
  getRuntimeEffective,
  getRuntimeBindingHistory,
  getToolCatalogOptions,
  runAutonomyTick,
  saveRuntimeBindings,
  validateRuntime,
  type AgentOption,
  type ApprovalItem,
  type AutonomyRun,
  type EffectiveRuntimeConfigResponse,
  type HatOption,
  type PolicyOption,
  type RuntimeBindingHistoryItem,
  type RuntimeValidationGate,
} from '@/lib/api/autonomy'
import { getAutomations, type AutomationListItem } from '@/lib/api/automations'
import {
  getAvailableModelsForUser,
  getEmailTriagePreview,
  type AvailableModel,
  type EmailTriagePreviewItem,
} from '@/lib/api/settings-email-triage'
import {
  JsonBlock,
  LoadingRows,
  MetricGrid,
  OperationsPage,
  SelectField,
  ops,
} from '../_parts/OperationsParts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type RuntimeMode = 'off' | 'propose' | 'auto'

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2)
  } catch {
    return '{}'
  }
}

function normalizeModelChoice(model: string | null | undefined): string {
  return model?.trim() || ''
}

function parseJsonObject(value: string): Record<string, unknown> {
  const trimmed = value.trim()
  if (!trimmed) return {}
  const parsed = JSON.parse(trimmed)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Value must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function isEmailBehavior(item: AutomationListItem): boolean {
  const eventKey = (item.trigger?.event_key || '').toLowerCase()
  const sourceProvider = (item.trigger?.source_provider || '').toLowerCase()
  return (
    eventKey.includes('email') ||
    sourceProvider.includes('gmail') ||
    sourceProvider.includes('outlook') ||
    sourceProvider.includes('microsoft')
  )
}

function runStatusTone(status: string): PrimitiveTone {
  if (status === 'failed') return 'danger'
  return status === 'completed' ? 'success' : 'neutral'
}

export default function AutonomySettingsPage() {
  const tChat = useTranslations('chat')
  const tModels = useTranslations('common.runtimeModels')
  const [hats, setHats] = useState<HatOption[]>([])
  const [agents, setAgents] = useState<AgentOption[]>([])
  const [policies, setPolicies] = useState<PolicyOption[]>([])
  const [toolOptions, setToolOptions] = useState<string[]>([])
  const [availableModels, setAvailableModels] = useState<AvailableModel[] | null>(null)

  const [selectedHatId, setSelectedHatId] = useState<string>('')
  const [selectedAgentId, setSelectedAgentId] = useState<string>('')
  const [selectedPolicyId, setSelectedPolicyId] = useState<string>('')
  const [autonomyMode, setAutonomyMode] = useState<RuntimeMode>('off')
  const [maxItemsPerTick, setMaxItemsPerTick] = useState<number>(20)
  const [tickIntervalSec, setTickIntervalSec] = useState<number>(60)

  const [modelProvider, setModelProvider] = useState<string>('')
  const [modelName, setModelName] = useState<string>('')
  const [modelTemperature, setModelTemperature] = useState<string>('0.2')
  const [modelMaxTokens, setModelMaxTokens] = useState<string>('800')

  const [allowedTools, setAllowedTools] = useState<string>('')
  const [dataScopeJson, setDataScopeJson] = useState<string>('{}')
  const [approvalRulesJson, setApprovalRulesJson] = useState<string>('{}')
  const [rateLimitsJson, setRateLimitsJson] = useState<string>('{}')

  const [effective, setEffective] = useState<EffectiveRuntimeConfigResponse | null>(null)
  const [validation, setValidation] = useState<{
    ok: boolean
    gates: RuntimeValidationGate[]
    warnings: RuntimeValidationGate[]
  } | null>(null)
  const [lastTickResult, setLastTickResult] = useState<Record<string, unknown> | null>(null)
  const [autonomyProposals, setAutonomyProposals] = useState<Array<Record<string, unknown>>>([])
  const [loadingAutonomyProposals, setLoadingAutonomyProposals] = useState(false)
  const [recentApprovals, setRecentApprovals] = useState<ApprovalItem[]>([])
  const [recentRuns, setRecentRuns] = useState<AutonomyRun[]>([])
  const [bindingHistory, setBindingHistory] = useState<RuntimeBindingHistoryItem[]>([])
  const [automations, setAutomations] = useState<AutomationListItem[]>([])
  const [mailPreview, setMailPreview] = useState<EmailTriagePreviewItem[]>([])
  const [loadingBindingHistory, setLoadingBindingHistory] = useState(false)
  const [loadingAutomations, setLoadingAutomations] = useState(false)
  const [loadingMailPreview, setLoadingMailPreview] = useState(false)
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false)

  const [loading, setLoading] = useState(true)
  const [isEditMode, setIsEditMode] = useState(false)
  const [saving, setSaving] = useState(false)
  const [validating, setValidating] = useState(false)
  const [runningTick, setRunningTick] = useState(false)
  const [activating, setActivating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  const selectedPolicy = useMemo(
    () => policies.find((policy) => policy.id === selectedPolicyId) ?? null,
    [policies, selectedPolicyId]
  )
  const selectedModelValue =
    modelProvider.trim() && modelName.trim()
      ? `${modelProvider.trim()}:${modelName.trim()}`
      : '__none__'
  const allowedToolSet = useMemo(
    () =>
      new Set(
        allowedTools
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      ),
    [allowedTools]
  )

  const applyEffectiveToForm = (runtime: EffectiveRuntimeConfigResponse) => {
    setAutonomyMode(runtime.effective_config.autonomy.mode)
    setMaxItemsPerTick(runtime.effective_config.autonomy.max_items_per_tick)
    setTickIntervalSec(runtime.effective_config.autonomy.tick_interval_sec)

    setSelectedAgentId(runtime.effective_config.agent.agent_id ?? '')
    setSelectedPolicyId(runtime.effective_config.policy.policy_id ?? '')

    setModelProvider(normalizeModelChoice(runtime.effective_config.model.provider))
    setModelName(normalizeModelChoice(runtime.effective_config.model.model))
    setModelTemperature(String(runtime.effective_config.model.temperature ?? 0.2))
    setModelMaxTokens(String(runtime.effective_config.model.max_output_tokens ?? 800))

    setAllowedTools(runtime.effective_config.policy.allowed_tools.join(', '))
    setDataScopeJson(formatJson(runtime.effective_config.policy.data_scope))
    setApprovalRulesJson(formatJson(runtime.effective_config.policy.approval_rules))
    setRateLimitsJson(formatJson(runtime.effective_config.policy.rate_limits))
  }

  useEffect(() => {
    const bootstrap = async () => {
      try {
        setLoading(true)
        setError(null)
        setLoadingAutomations(true)
        const [hatsData, agentsData, policiesData, toolsData, modelsData, automationsData] =
          await Promise.all([
            getHats(),
            getAgents(),
            getPolicies(),
            getToolCatalogOptions(),
            getAvailableModelsForUser().catch(() => null),
            getAutomations().catch(() => []),
          ])

        setHats(hatsData)
        setAgents(agentsData.filter((agent) => agent.status === 'active'))
        setPolicies(policiesData)
        setToolOptions(Array.from(new Set(toolsData.map((row) => row.tool_key).filter(Boolean))))
        setAvailableModels(modelsData)
        setAutomations(Array.isArray(automationsData) ? automationsData : [])

        const initialHatId = hatsData[0]?.id ?? ''
        setSelectedHatId(initialHatId)
      } catch (loadError) {
        setError(loadError instanceof Error ? loadError.message : 'Failed to load runtime data')
      } finally {
        setLoading(false)
        setLoadingAutomations(false)
      }
    }

    void bootstrap()
  }, [])

  const loadBindingHistory = async (hatId: string) => {
    try {
      setLoadingBindingHistory(true)
      const result = await getRuntimeBindingHistory({ hat_id: hatId, limit: 12 })
      setBindingHistory(result.items || [])
    } catch {
      setBindingHistory([])
    } finally {
      setLoadingBindingHistory(false)
    }
  }

  useEffect(() => {
    if (!selectedHatId) return
    const loadEffective = async () => {
      try {
        setError(null)
        setIsEditMode(false)
        const runtime = await getRuntimeEffective(selectedHatId)
        setEffective(runtime)
        applyEffectiveToForm(runtime)
        setLoadingAutonomyProposals(true)
        setLoadingDiagnostics(true)
        setLoadingMailPreview(true)
        const [
          proposalResult,
          runsResult,
          pendingApprovals,
          approvedApprovals,
          runtimeHistoryResult,
          mailPreviewResult,
        ] = await Promise.all([
          getAutonomyProposals({ hat_id: selectedHatId, limit: 20 }),
          getAutonomyRuns({ hat_id: selectedHatId, limit: 12 }),
          getApprovals({ hat_id: selectedHatId, status: 'pending', limit: 8 }),
          getApprovals({ hat_id: selectedHatId, status: 'approved', limit: 8 }),
          getRuntimeBindingHistory({ hat_id: selectedHatId, limit: 12 }),
          getEmailTriagePreview(12).catch(() => null),
        ])
        setAutonomyProposals(proposalResult.proposals || [])
        setRecentRuns((runsResult.runs || []).slice(0, 12))
        setRecentApprovals([
          ...(pendingApprovals.approvals || []),
          ...(approvedApprovals.approvals || []),
        ])
        setBindingHistory(runtimeHistoryResult.items || [])
        setMailPreview(Array.isArray(mailPreviewResult?.preview) ? mailPreviewResult.preview : [])
      } catch (loadError) {
        setError(loadError instanceof Error ? loadError.message : 'Failed to load runtime config')
      } finally {
        setLoadingAutonomyProposals(false)
        setLoadingDiagnostics(false)
        setLoadingMailPreview(false)
      }
    }

    void loadEffective()
  }, [selectedHatId])

  const onValidate = async () => {
    if (!selectedHatId) return
    try {
      setValidating(true)
      setError(null)
      setValidation(await validateRuntime(selectedHatId))
    } catch (validateError) {
      setError(validateError instanceof Error ? validateError.message : 'Validation failed')
    } finally {
      setValidating(false)
    }
  }

  const onSave = async () => {
    if (!selectedHatId || !isEditMode) return
    try {
      setSaving(true)
      setError(null)
      setSuccess(null)

      const nextPolicyId = selectedPolicyId || selectedPolicy?.id || null
      const payload = {
        hat_id: selectedHatId,
        agent_id: selectedAgentId || null,
        autonomy: {
          mode: autonomyMode,
          max_items_per_tick: Number(maxItemsPerTick),
          tick_interval_sec: Number(tickIntervalSec),
        },
        model: {
          provider: modelProvider || null,
          model: modelName || null,
          temperature: Number(modelTemperature),
          max_output_tokens: Number(modelMaxTokens),
        },
        policy: {
          policy_id: nextPolicyId,
          allowed_tools: allowedTools
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean),
          data_scope: parseJsonObject(dataScopeJson),
          approval_rules: parseJsonObject(approvalRulesJson),
          rate_limits: parseJsonObject(rateLimitsJson),
        },
      }

      const response = await saveRuntimeBindings(payload)
      setEffective(response)
      applyEffectiveToForm(response)
      setIsEditMode(false)
      setSuccess('Runtime bindings saved.')
      await loadBindingHistory(selectedHatId)
      await onValidate()
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Failed to save runtime bindings')
    } finally {
      setSaving(false)
    }
  }

  const onToggleTool = (toolKey: string) => {
    const next = new Set(allowedToolSet)
    if (next.has(toolKey)) next.delete(toolKey)
    else next.add(toolKey)
    setAllowedTools(Array.from(next).join(', '))
  }

  const onDryRunTick = async () => {
    if (!selectedHatId || !isEditMode) return
    try {
      setRunningTick(true)
      setError(null)
      setLastTickResult(await runAutonomyTick({ hat_id: selectedHatId, dry_run: true }))
      const proposalResult = await getAutonomyProposals({ hat_id: selectedHatId, limit: 20 })
      setAutonomyProposals(proposalResult.proposals || [])
      setSuccess('Dry-run runtime tick completed.')
    } catch (tickError) {
      setError(tickError instanceof Error ? tickError.message : 'Dry-run tick failed')
    } finally {
      setRunningTick(false)
    }
  }

  const onActivate = async () => {
    if (!selectedHatId || !isEditMode) return
    try {
      setActivating(true)
      setError(null)
      await activateAutonomy({ hat_id: selectedHatId, mode: autonomyMode })
      setSuccess(`Runtime activated in ${autonomyMode.toUpperCase()} mode.`)
      await loadBindingHistory(selectedHatId)
      await onValidate()
    } catch (activateError) {
      setError(activateError instanceof Error ? activateError.message : 'Activation failed')
    } finally {
      setActivating(false)
    }
  }

  const gateSummary = useMemo(() => {
    if (!validation) return null
    const failed = validation.gates.filter((gate) => !gate.ok)
    const warn = validation.warnings.filter((gate) => !gate.ok)
    return {
      failed,
      warn,
    }
  }, [validation])

  const validationRows = useMemo(
    () => (validation ? [...(validation.gates || []), ...(validation.warnings || [])] : []),
    [validation]
  )
  const blockingRows = useMemo(() => validationRows.filter((gate) => !gate.ok), [validationRows])
  const passingRows = useMemo(() => validationRows.filter((gate) => gate.ok), [validationRows])
  const sortedRecentApprovals = useMemo(
    () =>
      [...recentApprovals].sort((a, b) => {
        const at = new Date(a.updated_at || a.created_at || 0).getTime()
        const bt = new Date(b.updated_at || b.created_at || 0).getTime()
        return bt - at
      }),
    [recentApprovals]
  )
  const tickSummary = useMemo(() => {
    if (!lastTickResult) return null
    return {
      proposals: Number(lastTickResult.proposals_created ?? 0),
      runRequests: Number(lastTickResult.run_requests_created ?? 0),
      todosQueued: Number(lastTickResult.todos_queued ?? 0),
      pending: Number(lastTickResult.actions_pending_approval ?? 0),
      failures: Number(lastTickResult.run_requests_failed ?? lastTickResult.actions_failed ?? 0),
      runIds: Array.isArray(lastTickResult.produced_run_ids)
        ? lastTickResult.produced_run_ids
            .map((value) => String(value))
            .filter((value) => value.length > 0)
            .slice(0, 10)
        : [],
    }
  }, [lastTickResult])
  const emailBehaviors = useMemo(
    () => automations.filter((item) => isEmailBehavior(item)).slice(0, 8),
    [automations]
  )
  const enabledEmailBehaviors = useMemo(
    () => emailBehaviors.filter((item) => item.is_enabled).length,
    [emailBehaviors]
  )

  const onCancelEditing = () => {
    if (effective) {
      applyEffectiveToForm(effective)
    }
    setIsEditMode(false)
    setSuccess(null)
    setError(null)
  }
  const bindingInputsDisabled = !isEditMode

  return (
    <OperationsPage
      title="Runtime Control Plane"
      description="Govern runtime bindings (hat, agent, model, policy) from one place. This page does not author behaviors; it controls who/what can run them."
    >
      <PanelCard title="Runtime Map" icon="entity.map">
        <p className={ops.text}>
          Use Runtime for validation, limits, approvals posture, and activation controls. Build
          behavior logic in{' '}
          <Link href="/automations" className={ops.link}>
            Behaviors
          </Link>{' '}
          + Builder.
        </p>
        <div className={ops.row}>
          <Button asChild variant="neutral" size="sm">
            <Link href="/proposals">Proposals</Link>
          </Button>
          <Button asChild variant="neutral" size="sm">
            <Link href="#runs">{tModels('runs')}</Link>
          </Button>
          <Button asChild variant="neutral" size="sm">
            <Link href="/approvals">Approvals</Link>
          </Button>
          <Button asChild variant="neutral" size="sm">
            <Link href="/feed">Feed</Link>
          </Button>
          <Button asChild variant="neutral" size="sm">
            <Link href="/operations/email-gate">Mails</Link>
          </Button>
          <Button asChild variant="secondary" tone="amber" size="sm">
            <Link href="/automations">Legacy Automation</Link>
          </Button>
        </div>
      </PanelCard>

      {error ? (
        <Alert tone="danger" icon="status.danger" description={`Runtime: ${error}`} />
      ) : null}
      {success ? <Alert tone="success" icon="status.success" description={success} /> : null}

      <PanelCard title="Email Behavior Ownership" icon="entity.email">
        <p className={ops.text}>
          Email processing behavior is authored in{' '}
          <Link href="/automations" className={ops.link}>
            Behaviors
          </Link>
          , not in Runtime. Runtime only governs the active actor/model/policy used when those
          behaviors execute.
        </p>
        {loadingAutomations ? (
          <LoadingRows label="Loading behaviors" rows={2} />
        ) : (
          <>
            <p className={ops.text}>
              Email behaviors found: <span className={ops.strong}>{emailBehaviors.length}</span> ·
              Enabled: <span className={ops.strong}>{enabledEmailBehaviors}</span>
            </p>
            {emailBehaviors.length === 0 ? (
              <p className={ops.meta}>
                No email-triggered behaviors detected yet. Create one in Behaviors with trigger{' '}
                <code className={ops.mono}>email.received</code>.
              </p>
            ) : (
              <ul className={ops.rows}>
                {emailBehaviors.map((item) => (
                  <li key={item.id} className={ops.rowBetween}>
                    <div className={ops.grow}>
                      <p className={cn(ops.strong, ops.truncate)} title={item.name}>
                        {item.name}
                      </p>
                      <p className={ops.meta}>
                        trigger=
                        {item.trigger?.event_key || item.trigger?.trigger_type || 'manual'} · last
                        run{' '}
                        {item.last_run?.started_at
                          ? formatDisplayStamp(null, item.last_run.started_at, undefined, { style: STAMP.full })
                          : 'never'}
                      </p>
                    </div>
                    <Button asChild variant="neutral" size="xs">
                      <Link href={`/automations/${item.id}/builder`}>Open Builder</Link>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </PanelCard>

      <PanelCard title="Runtime Bindings" icon="navigation.settings">
        {loading ? (
          <LoadingRows label="Loading runtime control plane" rows={6} />
        ) : (
          <div className={ops.stackLoose}>
            <Alert
              tone={isEditMode ? 'warning' : 'info'}
              icon={isEditMode ? 'action.edit' : 'status.info'}
              density="compact"
            >
              <div className={cn(ops.rowBetween, ops.grow)}>
                <span>
                  {isEditMode
                    ? 'Maintenance Edit Mode is enabled. Changes are not applied until you save.'
                    : 'View Mode is active. Runtime bindings are read-only until you explicitly enable editing.'}
                </span>
                {isEditMode ? (
                  <Button
                    size="sm"
                    variant="neutral"
                    leadingIcon="action.close"
                    onClick={onCancelEditing}
                  >
                    Cancel Editing
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="neutral"
                    leadingIcon="action.edit"
                    onClick={() => setIsEditMode(true)}
                  >
                    Enable Editing
                  </Button>
                )}
              </div>
            </Alert>

            <div className={ops.formGrid}>
              <SelectField
                label="Hat"
                value={selectedHatId}
                onValueChange={setSelectedHatId}
                options={hats.map((hat) => ({ value: hat.id, label: hat.name }))}
              />
              <SelectField
                label="Agent"
                value={selectedAgentId}
                onValueChange={setSelectedAgentId}
                disabled={bindingInputsDisabled}
                options={[
                  { value: '', label: 'No agent' },
                  ...agents.map((agent) => ({
                    value: agent.id,
                    label: `${agent.name}${agent.role_name ? ` | ${agent.role_name}` : ''}`,
                  })),
                ]}
              />
              <SelectField
                label="Policy"
                value={selectedPolicyId}
                onValueChange={setSelectedPolicyId}
                disabled={bindingInputsDisabled}
                options={[
                  { value: '', label: 'Selected agent policy' },
                  ...policies.map((policy) => ({ value: policy.id, label: policy.name })),
                ]}
              />
              <SelectField
                label="Runtime Mode"
                value={autonomyMode}
                onValueChange={(value) => setAutonomyMode(value as RuntimeMode)}
                disabled={bindingInputsDisabled}
                options={[
                  { value: 'off', label: 'OFF' },
                  { value: 'propose', label: 'PROPOSE' },
                  { value: 'auto', label: 'AUTO' },
                ]}
              />
              <Field label="Max items per tick">
                <Input
                  type="number"
                  size="sm"
                  min={1}
                  max={200}
                  value={maxItemsPerTick}
                  onChange={(event) => setMaxItemsPerTick(Number(event.target.value || 20))}
                  disabled={bindingInputsDisabled}
                />
              </Field>
              <Field label="Tick interval (sec)">
                <Input
                  type="number"
                  size="sm"
                  min={10}
                  max={3600}
                  value={tickIntervalSec}
                  onChange={(event) => setTickIntervalSec(Number(event.target.value || 60))}
                  disabled={bindingInputsDisabled}
                />
              </Field>
            </div>

            <Card>
              <div className={ops.stack}>
                <p className={ops.strong}>Model</p>
                <div className={ops.formGrid} data-columns="4">
                  <div className={ops.span2}>
                    <SelectField
                      label={tModels('label')}
                      value={selectedModelValue === '__none__' ? '' : selectedModelValue}
                      onValueChange={(value) => {
                        if (!value) {
                          setModelProvider('')
                          setModelName('')
                          return
                        }
                        const [provider, ...nameParts] = value.split(':')
                        setModelProvider(provider || '')
                        setModelName(nameParts.join(':') || '')
                      }}
                      disabled={bindingInputsDisabled}
                      options={[
                        { value: '', label: tModels('select') },
                        ...(availableModels ?? []).map((model) => ({
                          value: `${model.provider}:${model.name}`,
                          label: `${model.provider} | ${model.name}`,
                        })),
                      ]}
                      description={
                        availableModels === null
                          ? tModels('unavailable')
                          : availableModels.length === 0 ? tModels('empty') : undefined
                      }
                    />
                  </div>
                  <Field label="temperature">
                    <Input
                      size="sm"
                      value={modelTemperature}
                      onChange={(event) => setModelTemperature(event.target.value)}
                      placeholder="temperature"
                      disabled={bindingInputsDisabled}
                    />
                  </Field>
                  <Field label="max_output_tokens">
                    <Input
                      size="sm"
                      value={modelMaxTokens}
                      onChange={(event) => setModelMaxTokens(event.target.value)}
                      placeholder="max_output_tokens"
                      disabled={bindingInputsDisabled}
                    />
                  </Field>
                </div>
              </div>
            </Card>

            <Card>
              <div className={ops.stackLoose}>
                <div>
                  <p className={ops.strong}>Policy Editors</p>
                  <p className={ops.meta}>
                    Tool keys from catalog: {toolOptions.slice(0, 12).join(', ')}
                    {toolOptions.length > 12 ? ', …' : ''}
                  </p>
                </div>
                <div className={ops.stack}>
                  <p className={ops.meta}>Quick tool picker</p>
                  <div className={ops.row}>
                    {toolOptions.slice(0, 24).map((toolKey) => {
                      const allowed = allowedToolSet.has(toolKey)
                      return (
                        <Button
                          key={toolKey}
                          type="button"
                          variant="neutral"
                          size="xs"
                          leadingIcon={allowed ? 'action.approve' : undefined}
                          aria-pressed={allowed}
                          onClick={() => onToggleTool(toolKey)}
                          disabled={bindingInputsDisabled}
                        >
                          {toolKey}
                        </Button>
                      )
                    })}
                  </div>
                </div>
                <Field label="Allowed tools (comma separated)">
                  <Input
                    size="sm"
                    value={allowedTools}
                    onChange={(event) => setAllowedTools(event.target.value)}
                    placeholder="tasks.create, tasks.update, proposals.execute"
                    disabled={bindingInputsDisabled}
                  />
                </Field>
                <Accordion type="multiple">
                  <AccordionItem value="policy-json">
                    <AccordionTrigger>Advanced policy JSON (optional)</AccordionTrigger>
                    <AccordionContent>
                      <div className={ops.stackLoose}>
                        <Field label="Data Scope (JSON)">
                          <Textarea
                            typography="code"
                            rows={5}
                            value={dataScopeJson}
                            onChange={(event) => setDataScopeJson(event.target.value)}
                            disabled={bindingInputsDisabled}
                          />
                        </Field>
                        <Field label="Approval Rules (JSON)">
                          <Textarea
                            typography="code"
                            rows={5}
                            value={approvalRulesJson}
                            onChange={(event) => setApprovalRulesJson(event.target.value)}
                            disabled={bindingInputsDisabled}
                          />
                        </Field>
                        <Field label="Rate Limits (JSON)">
                          <Textarea
                            typography="code"
                            rows={4}
                            value={rateLimitsJson}
                            onChange={(event) => setRateLimitsJson(event.target.value)}
                            disabled={bindingInputsDisabled}
                          />
                        </Field>
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                </Accordion>
              </div>
            </Card>

            <div className={ops.row}>
              <Button
                size="sm"
                leadingIcon="action.save"
                onClick={onSave}
                disabled={!selectedHatId || !isEditMode}
                loading={saving}
              >
                {saving ? 'Saving…' : 'Save Runtime Bindings'}
              </Button>
              <Button
                size="sm"
                variant="neutral"
                leadingIcon="entity.policy"
                onClick={onValidate}
                disabled={!selectedHatId}
                loading={validating}
              >
                {validating ? 'Validating…' : 'Validate'}
              </Button>
              <Button
                size="sm"
                variant="neutral"
                leadingIcon="action.run"
                onClick={onDryRunTick}
                disabled={!selectedHatId || !isEditMode}
                loading={runningTick}
              >
                {runningTick ? 'Running Dry-Run…' : 'Dry-Run Tick'}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                leadingIcon="entity.release"
                onClick={onActivate}
                disabled={!selectedHatId || !isEditMode}
                loading={activating}
              >
                {activating ? 'Activating…' : 'Go Live'}
              </Button>
              {!isEditMode ? (
                <Button
                  size="sm"
                  variant="neutral"
                  leadingIcon="action.edit"
                  onClick={() => setIsEditMode(true)}
                  disabled={!selectedHatId}
                >
                  Enable Editing
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="neutral"
                  leadingIcon="action.close"
                  onClick={onCancelEditing}
                >
                  Cancel
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                leadingIcon="action.refresh"
                onClick={() => {
                  if (!selectedHatId) return
                  void getRuntimeEffective(selectedHatId).then((runtime) => {
                    setEffective(runtime)
                    if (!isEditMode) {
                      applyEffectiveToForm(runtime)
                    }
                  })
                }}
                disabled={!selectedHatId}
              >
                Recompute
              </Button>
            </div>
          </div>
        )}
      </PanelCard>

      <PanelCard
        title="Runtime Binding Change History"
        icon="navigation.history"
        actions={
          selectedHatId && !loadingBindingHistory && bindingHistory.length > 0 ? (
            <Button
              size="xs"
              variant="neutral"
              leadingIcon="action.refresh"
              onClick={() => selectedHatId && void loadBindingHistory(selectedHatId)}
            >
              Refresh History
            </Button>
          ) : null
        }
      >
        {!selectedHatId ? (
          <StateNotice kind="empty" message="Select a hat to inspect history." />
        ) : loadingBindingHistory ? (
          <LoadingRows label="Loading binding history" />
        ) : bindingHistory.length === 0 ? (
          <StateNotice kind="empty" message="No binding-change audit entries yet for this hat." />
        ) : (
          <Accordion type="multiple">
            {bindingHistory.map((item) => (
              <AccordionItem key={item.id} value={item.id}>
                <AccordionTrigger>
                  {formatDisplayStamp(null, item.created_at, undefined, { style: STAMP.full })}{' '}
                  <span className={ops.meta}>
                    · actor={item.actor_type} · source={item.source} · status={item.status}
                  </span>
                </AccordionTrigger>
                <AccordionContent>
                  <div className={ops.stack}>
                    <div className={ops.row}>
                      {(item.changed_fields || []).length === 0 ? (
                        <Badge size="xs" icon={false}>
                          no field diff
                        </Badge>
                      ) : (
                        item.changed_fields.map((field) => (
                          <Badge key={`${item.id}-${field}`} size="xs" tone="success" icon={false}>
                            {field}
                          </Badge>
                        ))
                      )}
                    </div>
                    <p className={cn(ops.meta, ops.mono)}>
                      trace={item.trace_id} · actor_id={item.actor_id}
                    </p>
                    <JsonBlock value={item.patch || {}} label="patch" maxHeight="none" />
                  </div>
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        )}
      </PanelCard>

      <PanelCard title="Go Live Wizard" icon="entity.release">
        {!validation ? (
          <p className={ops.text}>
            Run <span className={ops.strong}>Validate</span> to see activation gates.
          </p>
        ) : (
          <div className={ops.stackLoose}>
            <Alert
              tone={validation.ok ? 'success' : 'warning'}
              role="status"
              icon={validation.ok ? 'status.success' : 'status.blocked'}
              title={`Go-live status: ${validation.ok ? 'Ready' : 'Blocked'}`}
              description={`Failed gates: ${gateSummary?.failed.length ?? 0} · Warnings: ${
                gateSummary?.warn.length ?? 0
              }`}
            />

            {blockingRows.length === 0 ? (
              <StateNotice kind="empty" message="All gates are currently passing." />
            ) : (
              <div className={ops.stack}>
                {blockingRows.map((gate) => (
                  <Alert
                    key={gate.key}
                    role="status"
                    tone={gate.level === 'warning' ? 'warning' : 'danger'}
                    icon={gate.level === 'warning' ? 'status.warning' : 'status.failed'}
                    title={gate.key}
                    description={gate.message}
                  />
                ))}
              </div>
            )}

            {passingRows.length > 0 && (
              <Accordion type="multiple">
                <AccordionItem value="passing">
                  <AccordionTrigger>Passing checks ({passingRows.length})</AccordionTrigger>
                  <AccordionContent>
                    <ul className={ops.rows}>
                      {passingRows.map((gate) => (
                        <li key={gate.key} className={ops.row}>
                          <Badge size="xs" tone="success">
                            {gate.key}
                          </Badge>
                          <span className={ops.meta}>{gate.message}</span>
                        </li>
                      ))}
                    </ul>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            )}
          </div>
        )}
      </PanelCard>

      <PanelCard title="Recent Mails (Triage)" icon="navigation.inbox">
        {loadingMailPreview ? (
          <LoadingRows label="Loading recent mails" />
        ) : mailPreview.length === 0 ? (
          <>
            <StateNotice kind="empty" message="No recent triage mails found." />
            <Link href="/operations/email-gate" className={cn(ops.meta, ops.link)}>
              Open Email Triage settings and preview
            </Link>
          </>
        ) : (
          <>
            <ul className={ops.rows}>
              {mailPreview.slice(0, 8).map((item) => (
                <li key={item.id} className={ops.stackTight}>
                  <p className={cn(ops.strong, ops.truncate)} title={item.subject || undefined}>
                    {item.subject || '(no subject)'}
                  </p>
                  <div className={ops.row}>
                    <Badge size="xs" icon={false}>
                      route={item.triage.route}
                    </Badge>
                    <Badge size="xs" icon={false}>
                      triage={item.triage.triage_score}
                    </Badge>
                    <Badge size="xs" icon={false}>
                      ai={item.ai_processing_state || 'n/a'}
                    </Badge>
                    {item.triage_ai?.category ? (
                      <Badge size="xs" tone="success" icon={false}>
                        {item.triage_ai.category}
                      </Badge>
                    ) : null}
                    <span className={ops.meta}>
                      received_at=
                      {item.received_at ? formatDisplayStamp(null, item.received_at, undefined, { style: STAMP.full }) : '—'}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
            <Link href="/operations/email-gate" className={cn(ops.meta, ops.link)}>
              Open full mail triage view
            </Link>
          </>
        )}
      </PanelCard>

      <PanelCard title="Runtime Snapshot (Advanced)" icon="entity.code">
        {!effective ? (
          <StateNotice kind="empty" message="No effective config loaded yet." />
        ) : (
          <>
            <div>
              <p className={ops.meta}>Config Hash</p>
              <p className={cn(ops.text, ops.mono)}>{effective.config_hash}</p>
            </div>
            <Accordion type="multiple">
              <AccordionItem value="effective">
                <AccordionTrigger>View effective runtime JSON</AccordionTrigger>
                <AccordionContent>
                  <JsonBlock value={effective.effective_config} label="Effective runtime JSON" />
                </AccordionContent>
              </AccordionItem>
              {lastTickResult ? (
                <AccordionItem value="tick">
                  <AccordionTrigger>Last dry-run tick result</AccordionTrigger>
                  <AccordionContent>
                    <div className={ops.stack}>
                      {tickSummary ? (
                        <>
                          <MetricGrid columns={5}>
                            <StatTile size="sm" label="Proposals" value={tickSummary.proposals} />
                            <StatTile
                              size="sm"
                              label="Run Requests"
                              value={tickSummary.runRequests}
                            />
                            <StatTile
                              size="sm"
                              label="Todos Queued"
                              value={tickSummary.todosQueued}
                            />
                            <StatTile
                              size="sm"
                              label="Pending Approval"
                              value={tickSummary.pending}
                            />
                            <StatTile size="sm" label="Run Failures" value={tickSummary.failures} />
                          </MetricGrid>
                          {tickSummary.runIds.length > 0 && (
                            <div className={ops.stack}>
                              <p className={ops.meta}>Produced run IDs</p>
                              <div className={ops.row}>
                                {tickSummary.runIds.map((runId) => (
                                  <Button key={runId} asChild variant="neutral" size="xs">
                                    <Link href="/operations/runtime">{runId}</Link>
                                  </Button>
                                ))}
                              </div>
                            </div>
                          )}
                        </>
                      ) : null}
                      <JsonBlock
                        value={lastTickResult}
                        label="Last dry-run tick result"
                        maxHeight="none"
                      />
                    </div>
                  </AccordionContent>
                </AccordionItem>
              ) : null}
            </Accordion>
          </>
        )}
      </PanelCard>

      <PanelCard title="Latest Runtime Proposals (This Hat)" icon="navigation.proposals">
        {loadingAutonomyProposals ? (
          <LoadingRows label="Loading proposals" />
        ) : autonomyProposals.length === 0 ? (
          <StateNotice kind="empty" message="No runtime proposals found for this hat yet." />
        ) : (
          <>
            <ul className={ops.rows}>
              {autonomyProposals.slice(0, 10).map((proposal) => (
                <li key={String(proposal.id)}>
                  <p className={ops.strong}>{String(proposal.title || 'Untitled proposal')}</p>
                  <p className={ops.meta}>
                    status={String(proposal.status || 'unknown')} · created_at=
                    {proposal.created_at
                      ? formatDisplayStamp(null, String(proposal.created_at), undefined, { style: STAMP.full })
                      : '—'}
                  </p>
                </li>
              ))}
            </ul>
            <Link href="/proposals" className={cn(ops.meta, ops.link)}>
              Open full proposals list
            </Link>
          </>
        )}
      </PanelCard>

      <PanelCard id="runs" title={tModels('diagnostics')} icon="navigation.monitoring">
        {loadingDiagnostics ? (
          <LoadingRows label="Loading diagnostics" />
        ) : (
          <div className={ops.grid2}>
            <div className={ops.stack}>
              <p className={ops.strong}>{tModels('recentRuns')}</p>
              {recentRuns.some(run => run.content_restricted) ? (
                <Alert description={tChat('run.restricted')} />
              ) : null}
              {recentRuns.length === 0 ? (
                <StateNotice kind="empty" message="No runs yet." />
              ) : (
                <ul className={ops.rows}>
                  {recentRuns.map((run) => (
                    <li key={run.id}>
                      <Link href={`/operations/runs/${run.id}`} className={ops.rowLink}>
                        <span className={cn(ops.meta, ops.mono, ops.truncate, ops.grow)}>
                          {run.id}
                        </span>
                        <span className={ops.meta}>
                          {tChat('timeline.toolFailure.durationSeconds', { duration: run.duration_ms / 1000 })}
                        </span>
                        <Badge size="xs" tone={runStatusTone(run.status)}>
                          {run.status}
                        </Badge>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className={ops.stack}>
              <p className={ops.strong}>Recent Approval Outcomes</p>
              {sortedRecentApprovals.length === 0 ? (
                <StateNotice kind="empty" message="No approvals yet." />
              ) : (
                <ul className={ops.rows}>
                  {sortedRecentApprovals.slice(0, 8).map((approval) => {
                    const resultJson = (approval.result_json || {}) as Record<string, unknown>
                    const mode = String(resultJson.approval_execution_mode || 'execute_now')
                    const workflowResumed = Boolean(
                      (resultJson.workflow_resume as Record<string, unknown> | undefined)?.resumed
                    )
                    const agenticResumed = Boolean(
                      (resultJson.agentic_resume as Record<string, unknown> | undefined)?.resumed
                    )
                    return (
                      <li key={approval.id} className={ops.stackTight}>
                        <div className={ops.lineCenter}>
                          <span className={cn(ops.meta, ops.mono, ops.truncate, ops.grow)}>
                            {approval.id}
                          </span>
                          <Badge size="xs" icon={false}>
                            {approval.approval_state}
                          </Badge>
                        </div>
                        <div className={ops.row}>
                          <Badge size="xs" icon={false}>
                            mode={mode}
                          </Badge>
                          {workflowResumed && (
                            <Badge size="xs" tone="success">
                              workflow resumed
                            </Badge>
                          )}
                          {agenticResumed && (
                            <Badge size="xs" tone="info">
                              agent run resumed
                            </Badge>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>
        )}
      </PanelCard>
    </OperationsPage>
  )
}
