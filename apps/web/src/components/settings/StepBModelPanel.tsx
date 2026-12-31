'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'

import {
  Alert,
  Button,
  Combobox,
  InfoPopover,
  Label,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Switch,
  cn,
  type ComboboxOption,
} from '@/design-system'
import {
  getAvailableModelsForUser,
  getEmailTriageSettings,
  updateEmailTriageSettings,
  type AvailableModel,
  type EmailTriageSettings,
  type EmailTriageSettingsResponse,
} from '@/lib/api/settings-email-triage'
import styles from './AiSettings.module.css'

type ModelMode = EmailTriageSettings['ai_model_mode']

type Draft = {
  ai_step_enabled: boolean
  ai_model_mode: ModelMode
  ai_model: string
  ai_employee_id: string | null
}

const NO_EMPLOYEE = '__none__'

const MODE_LABEL: Record<ModelMode, string> = {
  workspace_default: 'Workspace default',
  employee_default: 'AI employee default',
  custom: 'Custom model',
}

function normalizeModel(value: string | null | undefined): string {
  return value?.trim() || ''
}

function toDraft(settings: EmailTriageSettings): Draft {
  return {
    ai_step_enabled: settings.ai_step_enabled,
    ai_model_mode: settings.ai_model_mode,
    ai_model: normalizeModel(settings.ai_model),
    ai_employee_id: settings.ai_employee_id,
  }
}

/**
 * Step B model resolution for inbound email.
 *
 * This is the only reachable owner of `ai_step_enabled`, `ai_model_mode`, `ai_model` and
 * `ai_employee_id`. The controls used to live on the legacy Settings email-triage route, which
 * the compatibility registry redirects to this operator page (alias id settings.email-triage,
 * target operations.email-gate) — the redirect promised a successor that carried them, and this
 * panel is that promise kept.
 *
 * Deliberately not on the canonical inbound-email settings surface: its spec
 * (docs/email-inbound/specs/ui/inbound-email-rating.md, section 6.1) keeps model identifiers
 * read-only because they are operational, not preferences.
 */
export function StepBModelPanel() {
  const [response, setResponse] = useState<EmailTriageSettingsResponse | null>(null)
  const [availableModels, setAvailableModels] = useState<AvailableModel[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [settingsResponse, models] = await Promise.all([
        getEmailTriageSettings(),
        getAvailableModelsForUser().catch(() => [] as AvailableModel[]),
      ])
      setResponse(settingsResponse)
      setDraft(toDraft(settingsResponse.settings))
      setAvailableModels(models)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Failed to load Step B settings')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const employees = response?.step_b_options?.employees ?? []
  const workspaceDefaultModel = response?.step_b_options?.workspace_default_model ?? null
  const envStepEnabled = response?.runtime.env_ai_step_enabled ?? true
  const selectedEmployee = employees.find((employee) => employee.id === draft?.ai_employee_id)

  const modelOptions: ComboboxOption[] = useMemo(() => {
    const options = availableModels.map((model) => ({
      value: model.id,
      label: model.name,
      description: model.provider,
      searchText: `${model.name} ${model.id} ${model.provider}`,
    }))
    const current = normalizeModel(draft?.ai_model)
    if (current && !availableModels.some((model) => model.id === current)) {
      options.unshift({
        value: current,
        label: current,
        description: 'Saved earlier, no connected provider offers it now',
        searchText: current,
      })
    }
    return options
  }, [availableModels, draft?.ai_model])

  const update = useCallback((patch: Partial<Draft>) => {
    setSaved(false)
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev))
  }, [])

  const validate = useCallback(
    (value: Draft): string | null => {
      if (value.ai_model_mode === 'employee_default' && !value.ai_employee_id) {
        return 'Choose an AI employee, or pick a different model source.'
      }
      if (value.ai_model_mode === 'custom') {
        const model = normalizeModel(value.ai_model)
        if (!model) return 'Choose a custom model, or pick a different model source.'
        if (!availableModels.some((candidate) => candidate.id === model)) {
          return `No connected provider offers ${model}. Add its API key under Integrations, or pick a different model.`
        }
      }
      return null
    },
    [availableModels]
  )

  const save = useCallback(async () => {
    if (!draft) return
    const validationError = validate(draft)
    if (validationError) {
      setSaved(false)
      setError(validationError)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const result = await updateEmailTriageSettings({
        ai_step_enabled: draft.ai_step_enabled,
        ai_model_mode: draft.ai_model_mode,
        ai_model: normalizeModel(draft.ai_model),
        ai_employee_id: draft.ai_employee_id,
      })
      setDraft(toDraft(result.settings))
      setResponse((prev) => (prev ? { ...prev, settings: result.settings } : prev))
      setSaved(true)
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Failed to save Step B settings')
    } finally {
      setSaving(false)
    }
  }, [draft, validate])

  return (
    <PanelCard
      size="lg"
      title="Step B model"
      icon="entity.aiModel"
      actions={
        <InfoPopover label="Step B model">
          {'Step B is the per-email classification call that runs after the deterministic intake check. ' +
        'It resolves its model from the source chosen here: a custom model when the source is Custom, ' +
        'otherwise the workspace default, falling back to the selected AI employee when neither resolves. ' +
        'The resolved model is passed to the email.triage workload as an operation override.'}
        </InfoPopover>
      }
    >
      {loading ? (
        <div className={styles.stack} role="status" aria-label="Reading the saved Step B configuration.">
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      ) : !draft ? (
        <Alert tone="danger" icon="status.error">
          <div className={styles.between}>
            <span>{error ?? 'Step B settings are unavailable.'}</span>
            <Button variant="neutral" size="sm" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        </Alert>
      ) : (
        <div className={styles.stackWide}>
          <p className={styles.help}>
            These settings belong to your own mailbox. The runtime resolves them from the mailbox
            owner, so changing them here affects nobody else.
          </p>

          <div className={styles.toggle}>
            <div className={styles.stackTight}>
              <label htmlFor="step-b-enabled" className={styles.name}>
                Run Step B
              </label>
              <p className={styles.help}>
                When this is off, inbound mail is classified deterministically and no model is
                called, so the model source below has no effect.
              </p>
              {!envStepEnabled ? (
                <p className={cn(styles.help, styles.warning)}>
                  This deployment has EMAIL_TRIAGE_AI_STEP_ENABLED off, so Step B stays off whatever
                  you save here.
                </p>
              ) : null}
            </div>
            <Switch
              flush
              id="step-b-enabled"
              checked={draft.ai_step_enabled}
              onCheckedChange={(checked) => update({ ai_step_enabled: checked })}
              aria-label="Run Step B"
            />
          </div>

          <div className={styles.columns}>
            <div className={styles.stackTight}>
              <Label htmlFor="step-b-model-source">Model source</Label>
              <Select
                value={draft.ai_model_mode}
                onValueChange={(value) => update({ ai_model_mode: value as ModelMode })}
              >
                <SelectTrigger id="step-b-model-source" fill>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(['workspace_default', 'employee_default', 'custom'] as const).map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {MODE_LABEL[mode]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className={styles.help}>Where Step B takes its model from.</p>
              <p className={styles.help}>
                Workspace default: {workspaceDefaultModel || 'not configured'}
              </p>
            </div>

            <div className={styles.stackTight}>
              <Label htmlFor="step-b-employee">AI employee</Label>
              <Select
                value={draft.ai_employee_id ?? NO_EMPLOYEE}
                onValueChange={(value) =>
                  update({ ai_employee_id: value === NO_EMPLOYEE ? null : value })
                }
                disabled={employees.length === 0}
              >
                <SelectTrigger id="step-b-employee" fill>
                  <SelectValue placeholder="Select an AI employee" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_EMPLOYEE}>No AI employee</SelectItem>
                  {employees.map((employee) => (
                    <SelectItem key={employee.id} value={employee.id}>
                      {employee.name} ({employee.status})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className={styles.help}>
                Owns Step B for this mailbox and supplies the model when the source is AI employee
                default.
              </p>
              <p className={styles.help}>
                {employees.length === 0
                  ? 'No AI employees exist in this workspace yet.'
                  : selectedEmployee
                    ? `Its default model: ${selectedEmployee.default_model || 'not configured'}`
                    : 'No AI employee selected.'}
              </p>
            </div>

            <div className={cn(styles.stackTight, styles.wide)}>
              <Label htmlFor="step-b-custom-model">Custom model</Label>
              <Combobox
                id="step-b-custom-model"
                label="Custom model"
                searchLabel="Search models"
                options={modelOptions}
                value={draft.ai_model || null}
                onValueChange={(value) => update({ ai_model: value ?? '' })}
                placeholder="Select a connected model"
                searchPlaceholder="Search models"
                emptyMessage="No connected provider models. Add an API key under Integrations."
                disabled={draft.ai_model_mode !== 'custom'}
              />
              <p className={styles.help}>
                Used only when the model source is Custom. Only models your connected providers
                actually offer can be selected.
              </p>
            </div>
          </div>

          {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}

          <div className={styles.actionsStart}>
            <Button leadingIcon="action.save" size="sm" onClick={() => void save()} loading={saving}>
              Save Step B model
            </Button>
            {saved ? (
              <span className={cn(styles.help, styles.success)} role="status">
                Saved. The next Step B call uses it.
              </span>
            ) : null}
          </div>
        </div>
      )}
    </PanelCard>
  )
}
