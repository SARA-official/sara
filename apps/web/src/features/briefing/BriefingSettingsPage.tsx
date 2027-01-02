'use client'

import Link from 'next/link'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { InlineRow, SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { SettingsGroupSkeleton, SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Button,
  Card,
  Checkbox,
  Input,
  Progress,
  SaraIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@/design-system'
import {
  BRIEFING_PROMPT_KEYS,
  BriefingRequestError,
  type BriefingPromptKey,
  type BriefingSectionId,
  type BriefingSettings,
  type BriefingSettingsPatch,
} from '@/lib/api/briefing'
import {
  useBriefingProgress,
  useBriefingScopeKey,
  useBriefingSettings,
  useSaveBriefingSettings,
} from './briefing-queries'
import styles from './BriefingSettingsPage.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const HINT_TYPES = ['holiday', 'overlap', 'mail', 'calendar_change'] as const
/** Radix does not allow an empty item value; this word stands for "no own profile". */
const DEFAULT_PROFILE = 'default'
const SOURCE_KINDS = ['calendars', 'mailboxes', 'boards'] as const
type SourceKind = typeof SOURCE_KINDS[number]
type Draft = Omit<BriefingSettings, 'prompts' | 'horizon_days' | 'refresh_minutes'> & {
  horizon_days: string
  refresh_minutes: string
  prep_lead_input: string
  prompt_text: Record<BriefingPromptKey, string>
  prompt_custom: Record<BriefingPromptKey, boolean>
}

function draftFrom(settings: BriefingSettings): Draft {
  const { prompts, ...fields } = settings
  return {
    ...fields,
    sections: { ...settings.sections },
    order: [...settings.order],
    hint_types: { ...settings.hint_types },
    sources: Object.fromEntries(SOURCE_KINDS.map(key => [key, settings.sources[key] === null ? null : [...settings.sources[key]!]])) as Draft['sources'],
    horizon_days: String(settings.horizon_days),
    refresh_minutes: String(settings.refresh_minutes),
    prep_lead_input: String(settings.prep_lead_minutes ?? 15),
    prompt_text: Object.fromEntries(BRIEFING_PROMPT_KEYS.map(key => [key, prompts[key].text ?? prompts[key].effective_text])) as Draft['prompt_text'],
    prompt_custom: Object.fromEntries(BRIEFING_PROMPT_KEYS.map(key => [key, prompts[key].text !== null])) as Draft['prompt_custom'],
  }
}

function CheckRow({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <label className={styles.checkLabel}>
      <Checkbox checked={checked} onCheckedChange={value => onChange(value === true)} />
      {children}
    </label>
  )
}

/** The label of its row names this trigger through `id`. */
function SettingSelect({ id, value, onValueChange, options }: {
  id: string
  value: string
  onValueChange: (value: string) => void
  options: Array<{ value: string; label: string; disabled?: boolean }>
}) {
  return (
    <Select value={value} onValueChange={onValueChange}>
      <SelectTrigger id={id} size="sm" fill><SelectValue /></SelectTrigger>
      <SelectContent>
        {options.map(option => <SelectItem key={option.value} value={option.value} disabled={option.disabled}>{option.label}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}

/** Scope is part of the component identity: another actor/workspace never inherits a draft. */
export function BriefingSettingsPage() {
  const scopeKey = useBriefingScopeKey()
  return <BriefingSettingsForm key={scopeKey} />
}

function BriefingSettingsForm() {
  const t = useTranslations('briefingSettings')
  const calendarT = useTranslations('calendar.ownerSettings')
  const locale = useLocale()
  const query = useBriefingSettings()
  const save = useSaveBriefingSettings()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [baseline, setBaseline] = useState<BriefingSettings | null>(null)
  const [dirty, setDirty] = useState(false)
  const [requestId, setRequestId] = useState<string | null>(null)
  const [notice, setNotice] = useState<'conflict' | 'saveError' | 'invalid' | null>(null)
  const [skeleton, setSkeleton] = useState(false)
  const [loadNotice, setLoadNotice] = useState(false)
  const [dragged, setDragged] = useState<BriefingSectionId | null>(null)
  const mounted = useRef(true)
  const progress = useBriefingProgress(requestId)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (query.data && !draft) {
      setDraft(draftFrom(query.data.settings))
      setBaseline(query.data.settings)
    }
  }, [query.data, draft])

  useEffect(() => {
    if (query.data) {
      setSkeleton(false)
      setLoadNotice(false)
      return
    }
    const skeletonTimer = window.setTimeout(() => setSkeleton(true), 300)
    const noticeTimer = window.setTimeout(() => setLoadNotice(true), 5_000)
    return () => {
      window.clearTimeout(skeletonTimer)
      window.clearTimeout(noticeTimer)
    }
  }, [query.data])

  function change(update: (value: Draft) => Draft) {
    setDraft(value => value ? update(value) : value)
    setDirty(true)
    setNotice(null)
  }

  function move(section: BriefingSectionId, target: number) {
    change(value => {
      const order = [...value.order]
      const source = order.indexOf(section)
      if (source < 0 || target < 0 || target >= order.length) return value
      order.splice(source, 1)
      order.splice(target, 0, section)
      return { ...value, order }
    })
  }

  async function reload() {
    const result = await query.refetch()
    if (!mounted.current || !result.data || result.isError) return
    setDraft(draftFrom(result.data.settings))
    setBaseline(result.data.settings)
    setDirty(false)
    setNotice(null)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft || !baseline || save.isPending) return
    const days = Number(draft.horizon_days)
    const minutes = Number(draft.refresh_minutes)
    const prep = Number(draft.prep_lead_input)
    const prepPresent = typeof baseline.prep_lead_minutes === 'number' && typeof baseline.sections.prep === 'boolean'
    if (!draft.horizon_days.trim() || !draft.refresh_minutes.trim() || !Number.isInteger(days) || days < 0 || days > 31 || !Number.isSafeInteger(minutes) || minutes < 1 || (prepPresent && (!draft.prep_lead_input.trim() || !Number.isInteger(prep) || prep < 5 || prep > 60)) || BRIEFING_PROMPT_KEYS.some(key => draft.prompt_custom[key] && !draft.prompt_text[key].trim())) {
      setNotice('invalid')
      return
    }
    const prompts: BriefingSettingsPatch['prompts'] = {}
    for (const key of BRIEFING_PROMPT_KEYS) {
      const text = draft.prompt_custom[key] ? draft.prompt_text[key] : null
      if (text !== baseline.prompts[key].text) prompts[key] = text
    }
    // PATCH only the edited fields. Sending an unchanged null profile would reset an
    // existing runtime binding, and resending old sources can reject an unrelated edit.
    const patch: BriefingSettingsPatch = {
      ...(JSON.stringify(draft.sections) !== JSON.stringify(baseline.sections) ? { sections: { ...draft.sections } } : {}),
      ...(JSON.stringify(draft.order) !== JSON.stringify(baseline.order) ? { order: [...draft.order] } : {}),
      ...(days !== baseline.horizon_days ? { horizon_days: days } : {}),
      ...(minutes !== baseline.refresh_minutes ? { refresh_minutes: minutes } : {}),
      ...(JSON.stringify(draft.hint_types) !== JSON.stringify(baseline.hint_types) ? { hint_types: { ...draft.hint_types } } : {}),
      ...(JSON.stringify(draft.sources) !== JSON.stringify(baseline.sources) ? { sources: { ...draft.sources } } : {}),
      ...(draft.wording_profile_id !== baseline.wording_profile_id ? { wording_profile_id: draft.wording_profile_id } : {}),
      ...(draft.test_data !== baseline.test_data ? { test_data: draft.test_data } : {}),
      ...(Object.keys(prompts).length ? { prompts } : {}),
      ...(prepPresent && prep !== baseline.prep_lead_minutes ? { prep_lead_minutes: prep } : {}),
    }
    if (!Object.keys(patch).length) {
      setDirty(false)
      return
    }
    try {
      const result = await save.mutateAsync({ expected_version: baseline.version, patch })
      if (!mounted.current) return
      setBaseline(result.settings)
      setDraft(draftFrom(result.settings))
      setRequestId(result.request_id)
      setDirty(false)
      setNotice(null)
    } catch (error) {
      if (!mounted.current) return
      setNotice(error instanceof BriefingRequestError && error.status === 409 ? 'conflict' : 'saveError')
    }
  }

  const sectionLabel = (key: BriefingSectionId) => t(`sections.${key}`)
  const formDisabled = save.isPending
  const canShowPrep = typeof baseline?.prep_lead_minutes === 'number' && typeof baseline.sections.prep === 'boolean'
  const formatDate = (value: string) => {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? t('notRecorded') : formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true })
  }

  return (
    <SettingsPageFrame
      title={t('title')}
      description={t('description')}
      actions={
        <>
          {baseline ? <span className={styles.version}>{t('version', { version: baseline.version })}</span> : null}
          <Button asChild variant="neutral" size="sm"><Link href="/briefing">{t('openBriefing')}</Link></Button>
        </>
      }
    >

      {notice ? (
        <Alert tone={notice === 'saveError' ? 'danger' : 'warning'} role="alert" density="compact">
          <div className={styles.noticeActions}>
            <span>{t(notice)}</span>
            {notice === 'conflict' ? (
              <>
                <Button variant="neutral" size="sm" onClick={() => void reload()} loading={query.isFetching}>{t('reload')}</Button>
                <span>{t('reloadHint')}</span>
              </>
            ) : null}
          </div>
        </Alert>
      ) : null}

      {loadNotice && !query.data ? <Alert tone="neutral" role="status" density="compact">{t('loadDelayed')}</Alert> : null}

      {progress.data ? (
        <section aria-live="polite" aria-label={t('buildProgress')}>
          <Progress
            size="xs"
            label={t('buildProgress')}
            statusText={t(`progress.${progress.data.state}`, { done: progress.data.completed, total: progress.data.total, failed: progress.data.failed })}
            max={progress.data.total || 1}
            value={progress.data.completed}
          />
        </section>
      ) : null}

      {!draft || !query.data ? (
        skeleton ? <Card flush aria-hidden="true"><SettingsGroupSkeleton rows={7} /></Card> : null
      ) : (
        <form onSubmit={submit}>
          <fieldset disabled={formDisabled} className={styles.form}>
            <SettingsGroup title={t('sectionTitle')} description={t('sectionHint')} wrapDescription>
              <ol className={styles.rows}>
                {draft.order.map((key, index) => (
                  <li key={key} className={`${styles.row} ${dragged === key ? styles.dragging : ''}`} onDragOver={event => { if (dragged) event.preventDefault() }} onDrop={event => { event.preventDefault(); if (dragged) move(dragged, index); setDragged(null) }}>
                    <span draggable={!formDisabled} className={styles.grip} onDragStart={event => { setDragged(key); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', key) }} onDragEnd={() => setDragged(null)} aria-hidden="true"><SaraIcon name="action.drag" size="md" decorative /></span>
                    <CheckRow checked={draft.sections[key]} onChange={checked => change(value => ({ ...value, sections: { ...value.sections, [key]: checked } }))}>
                      <span>{sectionLabel(key)}</span>
                    </CheckRow>
                    <div className={styles.moves}>
                      <Button variant="ghost" iconOnly disabledLook="dimmed" icon="action.moveUp" disabled={index === 0 || formDisabled} aria-label={t('moveUp', { section: sectionLabel(key) })} onClick={() => move(key, index - 1)} />
                      <Button variant="ghost" iconOnly disabledLook="dimmed" icon="action.moveDown" disabled={index === draft.order.length - 1 || formDisabled} aria-label={t('moveDown', { section: sectionLabel(key) })} onClick={() => move(key, index + 1)} />
                    </div>
                  </li>
                ))}
              </ol>
            </SettingsGroup>

            <SettingsGroup title={t('scheduleTitle')}>
              <InlineRow htmlFor="briefing-horizon" label={t('horizon')}>
                <Input id="briefing-horizon" size="sm" type="number" min={0} max={31} step={1} required value={draft.horizon_days} onChange={event => change(value => ({ ...value, horizon_days: event.target.value }))} />
              </InlineRow>
              <InlineRow htmlFor="briefing-refresh" label={t('refresh')}>
                <Input id="briefing-refresh" size="sm" type="number" min={1} step={1} required value={draft.refresh_minutes} onChange={event => change(value => ({ ...value, refresh_minutes: event.target.value }))} />
              </InlineRow>
              {canShowPrep ? (
                <div className={styles.checkRow}>
                  <CheckRow checked={draft.sections.prep === true} onChange={checked => change(value => ({ ...value, sections: { ...value.sections, prep: checked } }))}><span>{t('prepEnabled')}</span></CheckRow>
                </div>
              ) : null}
              {canShowPrep ? (
                <InlineRow htmlFor="briefing-prep-lead" label={t('prepLead')}>
                  <Input id="briefing-prep-lead" size="sm" type="number" min={5} max={60} step={1} required value={draft.prep_lead_input} onChange={event => change(value => ({ ...value, prep_lead_input: event.target.value }))} />
                </InlineRow>
              ) : null}
            </SettingsGroup>

            <SettingsGroup title={t('hintsTitle')}>
              {HINT_TYPES.map(key => <div className={styles.checkRow} key={key}><CheckRow checked={draft.hint_types[key]} onChange={checked => change(value => ({ ...value, hint_types: { ...value.hint_types, [key]: checked } }))}><span>{t(`hintTypes.${key}`)}</span></CheckRow></div>)}
            </SettingsGroup>

            <SettingsGroup title={t('sourcesTitle')}>
              {SOURCE_KINDS.map(kind => (
                <fieldset className={styles.sourceGroup} key={kind}>
                  <legend>{t(`sources.${kind}`)}</legend>
                  {kind === 'calendars' ? <Button asChild variant="ghost" appearance="link" tone="accent" size="sm" flush><Link href="/settings/calendars">{calendarT('manage')}</Link></Button> : null}
                  <CheckRow checked={draft.sources[kind] === null} onChange={checked => change(value => ({ ...value, sources: { ...value.sources, [kind]: checked ? null : [] } }))}><span>{t('allSources')}</span></CheckRow>
                  <div className={styles.sourceOptions}>
                    {query.data.source_options[kind].map(source => (
                      <CheckRow key={source.id} checked={draft.sources[kind] === null || draft.sources[kind]!.includes(source.id)} onChange={checked => change(value => {
                        const current = value.sources[kind] ?? query.data!.source_options[kind].map(option => option.id)
                        const selection = checked ? [...current.filter(id => id !== source.id), source.id] : current.filter(id => id !== source.id)
                        return { ...value, sources: { ...value.sources, [kind]: selection } }
                      })}>
                        <span className={styles.sourceOption}><span>{source.label}</span>{'email' in source && typeof source.email === 'string' && source.email && source.email !== source.label ? <span className={styles.sourceDetail}>{source.email}</span> : null}</span>
                      </CheckRow>
                    ))}
                  </div>
                </fieldset>
              ))}
            </SettingsGroup>

            <SettingsGroup title={t('wordingTitle')}>
              <InlineRow htmlFor="briefing-wording-profile" label={t('wordingProfile')}>
                <SettingSelect
                  id="briefing-wording-profile"
                  value={draft.wording_profile_id ?? DEFAULT_PROFILE}
                  onValueChange={next => change(value => ({ ...value, wording_profile_id: next === DEFAULT_PROFILE ? null : next }))}
                  options={[
                    { value: DEFAULT_PROFILE, label: t('defaultProfile') },
                    ...(draft.wording_profile_id && !query.data.model_options.some(profile => profile.id === draft.wording_profile_id) ? [{ value: draft.wording_profile_id, label: t('unavailableProfile'), disabled: true }] : []),
                    ...query.data.model_options.map(profile => ({ value: profile.id, label: `${profile.label} · ${profile.model}` })),
                  ]}
                />
              </InlineRow>
              <InlineRow htmlFor="briefing-test-data" label={t('testData')}>
                <SettingSelect
                  id="briefing-test-data"
                  value={draft.test_data}
                  onValueChange={next => change(value => ({ ...value, test_data: next as Draft['test_data'] }))}
                  options={(['collapsed', 'expanded', 'hidden'] as const).map(mode => ({ value: mode, label: t(`testModes.${mode}`) }))}
                />
              </InlineRow>
            </SettingsGroup>

            <SettingsGroup title={t('promptsTitle')} description={t('promptsHint')} wrapDescription>
              {BRIEFING_PROMPT_KEYS.map(key => {
                const prompt = baseline!.prompts[key]
                return (
                  <div className={styles.promptRow} key={key}>
                    <Accordion type="single" collapsible variant="plain">
                      <AccordionItem value={key}>
                        <AccordionTrigger aside={<span className={styles.version}>{t('version', { version: prompt.version })}</span>}>{t(`prompts.${key}`)}</AccordionTrigger>
                        <AccordionContent contentClassName={styles.promptBody}>
                          <CheckRow checked={draft.prompt_custom[key]} onChange={checked => change(value => ({ ...value, prompt_custom: { ...value.prompt_custom, [key]: checked }, prompt_text: { ...value.prompt_text, [key]: checked ? value.prompt_text[key] : query.data!.defaults.prompts[key].effective_text } }))}><span>{t('customPrompt')}</span></CheckRow>
                          <Textarea rows={8} aria-label={t(`prompts.${key}`)} readOnly={!draft.prompt_custom[key]} required={draft.prompt_custom[key]} value={draft.prompt_text[key]} onChange={event => change(value => ({ ...value, prompt_text: { ...value.prompt_text, [key]: event.target.value } }))} />
                          <Accordion type="single" collapsible variant="plain">
                            <AccordionItem value="history">
                              <AccordionTrigger>{t('history', { count: prompt.history.length })}</AccordionTrigger>
                              <AccordionContent contentClassName={styles.history}>
                                {prompt.history.map(entry => <Card key={entry.version} size="sm" role="article"><div className={styles.version}>{t('historyVersion', { version: entry.version, date: formatDate(entry.changed_at) })}</div><div className={styles.historyText}>{entry.text ?? t('defaultPrompt')}</div></Card>)}
                              </AccordionContent>
                            </AccordionItem>
                          </Accordion>
                        </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                  </div>
                )
              })}
            </SettingsGroup>
            <div className={styles.actions}>
              <Button type="submit" size="sm" disabled={!dirty || formDisabled} loading={save.isPending}>{t('save')}</Button>
              <Button variant="neutral" size="sm" disabled={!dirty || formDisabled} onClick={() => { setDraft(draftFrom(baseline!)); setDirty(false); setNotice(null) }}>{t('discard')}</Button>
            </div>
          </fieldset>
        </form>
      )}
    </SettingsPageFrame>
  )
}
