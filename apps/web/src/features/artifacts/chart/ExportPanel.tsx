'use client'
import { useEffect, useId, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Field,
  Input,
  Label,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  Switch,
} from '@/design-system'
import {
  chartExportApi,
  type ChartExportOptions,
  type ChartExportSettings,
} from '@/lib/api/chart-export'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { chartDataText, type ChartTable } from './source'
import styles from '../ChartViewer.module.css'

/** A visible label over a canonical select. */
function ChoiceField({
  label,
  value,
  options,
  onValueChange,
}: {
  label: string
  value: string
  options: ReadonlyArray<{ value: string; label: ReactNode }>
  onValueChange: (value: string) => void
}) {
  const id = useId()
  return (
    <div className={styles.exportField}>
      <Label id={`${id}-label`} htmlFor={id}>
        {label}
      </Label>
      <Select value={value} onValueChange={onValueChange}>
        <SelectTrigger id={id} fill aria-labelledby={`${id}-label`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

export function ChartExportFields({
  value,
  onChange,
}: {
  value: ChartExportOptions
  onChange: (value: ChartExportOptions) => void
}) {
  const t = useTranslations('chat.artifact.chart')
  const id = useId()
  const choices = {
    format: ['png', 'svg'],
    aspect: ['16:9', '4:3', '1:1', '3:4', 'auto'],
    scale: [1, 2, 3],
    theme: ['neutral', 'light', 'dark', 'presentation'],
  } as const
  return (
    <div className={styles.exportFields}>
      {Object.entries(choices).map(([key, items]) => (
        <ChoiceField
          key={key}
          label={t(`export.${key}`)}
          value={String(value[key as keyof typeof choices])}
          options={items.map((item) => ({
            value: String(item),
            label:
              key === 'theme' || item === 'auto'
                ? t(`export.${item}`)
                : String(item).toUpperCase(),
          }))}
          onValueChange={(next) =>
            onChange({ ...value, [key]: key === 'scale' ? Number(next) : next })
          }
        />
      ))}
      <Field label={t('export.width')}>
        <Input
          type="number"
          min={320}
          max={4096}
          step={1}
          value={value.width}
          onChange={(e) =>
            onChange({ ...value, width: Number(e.target.value) })
          }
        />
      </Field>
      <fieldset className={styles.includeFields}>
        <legend>{t('export.include')}</legend>
        {Object.entries(value.include).map(([key, enabled]) => (
          <div className={styles.includeField} key={key}>
            <Switch
              id={`${id}-${key}`}
              checked={enabled}
              onCheckedChange={(checked) =>
                onChange({
                  ...value,
                  include: { ...value.include, [key]: checked },
                })
              }
            />
            <Label htmlFor={`${id}-${key}`}>{t(`export.${key}`)}</Label>
          </div>
        ))}
      </fieldset>
    </div>
  )
}
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
function useExportSettings() {
  const [settings, setSettings] = useState<ChartExportSettings | null>(null)
  const [value, setValue] = useState<ChartExportOptions | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const load = async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await chartExportApi.getSettings()
      setSettings(result)
      setValue(result.effective)
    } catch (error) {
      setError(message(error))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    let active = true
    chartExportApi.getSettings().then(
      (result) => {
        if (active) {
          setSettings(result)
          setValue(result.effective)
        }
      },
      (error) => {
        if (active) setError(message(error))
      },
    )
    return () => {
      active = false
    }
  }, [])
  const run = async (action: () => Promise<unknown>, saving = false) => {
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      await action()
      if (saving) setSaved(true)
    } catch (error) {
      setError(message(error))
    } finally {
      setBusy(false)
    }
  }
  return { settings, value, setValue, error, busy, saved, load, run }
}
export function ChartExportPanel({
  artifactId,
  table,
  title,
}: {
  artifactId: string
  table: ChartTable
  title: string
}) {
  const t = useTranslations('chat.artifact.chart')
  const state = useExportSettings()
  const valid =
    state.value &&
    Number.isInteger(state.value.width) &&
    state.value.width >= 320 &&
    state.value.width <= 4096
  return (
    <section className={styles.exportSheet} aria-label={t('exportOptions')}>
      <ExportState state={state} />
      <div className={styles.exportPanel}>
        <Button
          size="sm"
          disabled={!state.settings}
          loading={state.busy}
          onClick={() => {
            if (state.settings)
              void state.run(() =>
                chartExportApi.download(artifactId, state.settings!.effective),
              )
          }}
        >
          {t('export.quickDownload')}
        </Button>
      </div>
      {state.value ? (
        <Accordion type="single" collapsible>
          <AccordionItem value="extended">
            <AccordionTrigger>{t('export.extended')}</AccordionTrigger>
            <AccordionContent>
              <ChartExportFields
                value={state.value}
                onChange={state.setValue}
              />
              <div className={styles.exportPanel}>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!valid || state.busy}
                  onClick={() => {
                    if (state.value)
                      void state.run(() =>
                        chartExportApi.download(artifactId, state.value!),
                      )
                  }}
                >
                  {t('export.download')}
                </Button>
                <Button
                  variant="neutral"
                  size="sm"
                  disabled={!valid || state.busy}
                  onClick={() => {
                    if (state.value)
                      void state.run(async () => {
                        await chartExportApi.saveSettings('user', state.value!)
                        await state.load()
                      }, true)
                  }}
                >
                  {t('export.saveMine')}
                </Button>
              </div>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
      <div
        className={styles.exportPanel}
        role="group"
        aria-label={t('export.data')}
      >
        {(['csv', 'tsv', 'json'] as const).map((format) => (
          <Button
            variant="neutral"
            size="sm"
            key={format}
            onClick={() => {
              const url = URL.createObjectURL(
                new Blob([chartDataText(table, format)], {
                  type:
                    format === 'json'
                      ? 'application/json'
                      : format === 'csv'
                        ? 'text/csv;charset=utf-8'
                        : 'text/tab-separated-values;charset=utf-8',
                }),
              )
              const link = document.createElement('a')
              link.href = url
              link.download = `${title}.${format}`
              link.click()
              URL.revokeObjectURL(url)
            }}
          >
            {format.toUpperCase()}
          </Button>
        ))}
      </div>
      {state.saved ? <p role="status">{t('export.saved')}</p> : null}
    </section>
  )
}

/** Loading and failure of the export settings, the same in the chat panel and the settings page. */
function ExportState({ state }: { state: ReturnType<typeof useExportSettings> }) {
  const t = useTranslations('chat.artifact.chart')
  if (state.error) {
    return (
      <StateNotice
        kind="error"
        message={state.error}
        action={state.busy ? null : { label: t('retry'), onAction: () => void state.load() }}
      />
    )
  }
  if (state.value) return null
  return (
    <div role="status" aria-label={t('export.loading')} className={styles.exportLoading}>
      <Skeleton size="md" />
      <Skeleton size="md" />
    </div>
  )
}

/** One section in the existing process settings surface, using Core's workspace capability. */
export function ChartExportSettingsSection() {
  const t = useTranslations('chat.artifact.chart')
  const state = useExportSettings()
  const [admin, setAdmin] = useState(false)
  const [scope, setScope] = useState<'workspace' | 'user'>('user')
  useEffect(() => {
    if (!state.settings) return
    const system = state.settings.system
    const baseline =
      scope === 'workspace'
        ? system
        : {
            ...system,
            ...state.settings.workspace,
            include: {
              ...system.include,
              ...state.settings.workspace?.include,
            },
          }
    const override = state.settings[scope]
    state.setValue({
      ...baseline,
      ...override,
      include: { ...baseline.include, ...override?.include },
    })
  }, [state.settings, scope, state.setValue])
  useEffect(() => {
    let active = true
    void getCurrentTenant().then((tenant) => {
      if (active)
        setAdmin(
          Boolean(
            tenant &&
            (tenant.role === 'admin' || tenant.is_platform_admin === true),
          ),
        )
    })
    return () => {
      active = false
    }
  }, [])
  const valid =
    state.value &&
    Number.isInteger(state.value.width) &&
    state.value.width >= 320 &&
    state.value.width <= 4096
  return (
    <PanelCard
      size="lg"
      aria-label={t('export.sectionTitle')}
      title={t('export.sectionTitle')}
    >
      {admin ? (
        <ChoiceField
          label={t('export.scope')}
          value={scope}
          options={[
            { value: 'user', label: t('export.mySettings') },
            { value: 'workspace', label: t('export.workspace') },
          ]}
          onValueChange={(value) => setScope(value as 'workspace' | 'user')}
        />
      ) : (
        <p>{t('export.mySettings')}</p>
      )}
      <ExportState state={state} />
      {state.value ? (
        <>
          <ChartExportFields value={state.value} onChange={state.setValue} />
          <div className={styles.exportPanel}>
            <Button
              size="sm"
              disabled={!valid}
              loading={state.busy}
              onClick={() =>
                void state.run(async () => {
                  await chartExportApi.saveSettings(scope, state.value!)
                  await state.load()
                }, true)
              }
            >
              {t('export.save')}
            </Button>
            <Button
              variant="neutral"
              size="sm"
              disabled={state.busy}
              onClick={() =>
                void state.run(async () => {
                  await chartExportApi.saveSettings(scope, null)
                  await state.load()
                }, true)
              }
            >
              {t('export.reset')}
            </Button>
          </div>
        </>
      ) : null}
      {state.saved ? <p role="status">{t('export.saved')}</p> : null}
    </PanelCard>
  )
}
