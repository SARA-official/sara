'use client'

import { Fragment, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Checkbox,
  Switch,
  InfoPopover,
  Input,
  ProcessPromptSettingsFields,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  SaraIcon,
  StateNotice,
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from '@/design-system'
import type { ProactiveConfiguration, ProactiveEnvelope } from '@/lib/api/proactive'
import { proactiveToolGroups } from './proactiveToolGroups'
import { ModelSettingRow } from './ModelSettingRow'
import { PROACTIVE_INTERVAL_PRESETS, isPresetInterval, parseCustomHours } from './proactiveInterval'
import styles from './ProactiveScreen.module.css'

interface Props {
  data: ProactiveEnvelope
  draft: ProactiveConfiguration
  busy: boolean
  onChange: (configuration: ProactiveConfiguration) => void
}
export function ProactiveSettingsPanel({ data, draft, busy, onChange }: Props) {
  const t = useTranslations('settings.proactive')
  const toolLabel = (name: string) =>
    t.has(`tools.${name}.label`) ? t(`tools.${name}.label`) : name.replace(/_/g, ' ')
  const documentTools = proactiveToolGroups.documents
  // Core always refuses these two for B (internal_write_not_offered); the stored denylist is left untouched.
  const chatOnlyTools: readonly string[] = ['note_create', 'note_append']
  const documentsAllowed = documentTools.every((name) => !draft.tool_denylist.includes(name))
  const knownTools = new Set<string>(Object.values(proactiveToolGroups).flat())
  const [search, setSearch] = useState('')
  // "Eigene": any stored whole-hour value that is not a preset (3 h, 5 h ...), or the user just picked it.
  const [customChosen, setCustomChosen] = useState(false)
  // The field shows the draft's hours; only a rejected entry is kept as typed text next to its error line.
  const [hoursText, setHoursText] = useState('')
  const [hoursInvalid, setHoursInvalid] = useState(false)
  const isCustom = customChosen || (draft.interval_minutes !== null && !isPresetInterval(draft.interval_minutes))
  const shownHours = hoursInvalid || draft.interval_minutes === null || draft.interval_minutes % 60 !== 0
    ? hoursText : String(draft.interval_minutes / 60)
  const selectValue =
    draft.interval_minutes === null ? '__manual__' : isCustom ? '__custom__' : String(draft.interval_minutes)
  const patch = (value: Partial<ProactiveConfiguration>) => onChange({ ...draft, ...value })
  const tools = data.effective_tools.filter((tool) =>
    `${tool.name} ${toolLabel(tool.name)} ${t.has(`tools.${tool.name}.details`) ? t(`tools.${tool.name}.details`) : ''}`
      .toLocaleLowerCase()
      .includes(search.toLocaleLowerCase())
  )
  return (
    <div className={styles.settingsForm}>
      <ProcessPromptSettingsFields
        systemPromptId="proactive-system-prompt"
        systemPromptLabel={t('systemPrompt')}
        systemPrompt={draft.system_prompt}
        onSystemPromptChange={(system_prompt) => patch({ system_prompt })}
        includeSaraPersona={draft.include_sara_persona === true}
        personaLabel={t('includeSaraPersona')}
        onIncludeSaraPersonaChange={(include_sara_persona) => patch({ include_sara_persona })}
        disabled={busy}
        additionalTextField={{
          id: 'proactive-wake-prompt',
          label: t('wakePrompt'),
          value: draft.wake_prompt,
          onChange: (wake_prompt) => patch({ wake_prompt }),
        }}
      />
      <ModelSettingRow
        label={t('model')}
        value={draft.model ?? '__default__'}
        disabled={busy}
        options={[
          { value: '__default__', label: t('defaultModel') },
          ...data.models.map((model) => ({
            value: model.selection_model,
            label: model.label,
            description: model.provider_label,
            searchText: `${model.label} ${model.selection_model}`,
          })),
        ]}
        searchLabel={t('searchModels')}
        searchPlaceholder={t('searchModels')}
        emptyMessage={t('noModels')}
        onValueChange={(model) => patch({ model: model === '__default__' ? null : model })}
      />
      <section className={styles.field}>
        <span className={styles.fieldLabel}>{t('interval')}</span>
        <div className={styles.fieldWidth}>
        <Select
          value={selectValue}
          disabled={busy}
          onValueChange={(value) => {
            if (value === '__manual__') {
              setCustomChosen(false)
              patch({ interval_minutes: null })
            } else if (value === '__custom__') {
              // Start from the current whole-hour value, else 1 h; the field below then edits it.
              const hours = draft.interval_minutes !== null && draft.interval_minutes % 60 === 0
                ? draft.interval_minutes / 60 : 1
              setCustomChosen(true)
              setHoursText(String(hours))
              setHoursInvalid(false)
              patch({ interval_minutes: hours * 60 })
            } else {
              setCustomChosen(false)
              setHoursInvalid(false)
              patch({ interval_minutes: Number(value) })
            }
          }}
        >
          <SelectTrigger fill aria-label={t('interval')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__manual__">{t('manual')}</SelectItem>
            {PROACTIVE_INTERVAL_PRESETS.map((value) => (
              <SelectItem key={value} value={String(value)}>
                {value < 60 ? t('minutes', { count: value }) : t('hours', { count: value / 60 })}
              </SelectItem>
            ))}
            <SelectItem value="__custom__">{t('intervalCustom')}</SelectItem>
          </SelectContent>
        </Select>
        </div>
        {isCustom ? (
          <>
            <div className={styles.fieldWidth}>
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={24}
              step={1}
              aria-label={t('intervalCustomHours')}
              value={shownHours}
              invalid={hoursInvalid}
              disabled={busy}
              trailingAdornment={t('hoursSuffix')}
              onChange={(e) => {
                const text = e.target.value
                const hours = parseCustomHours(text)
                setHoursText(text)
                setHoursInvalid(hours === null)
                // A rejected entry never reaches the draft: the last valid cadence stays and the error line explains it.
                if (hours !== null) patch({ interval_minutes: hours * 60 })
              }}
            />
            </div>
            {hoursInvalid ? (
              <p className={styles.fieldError} role="alert">{t('intervalCustomInvalid')}</p>
            ) : null}
          </>
        ) : null}
      </section>
      <label className={styles.activityOption}>
        <Switch
          flush
          checked={draft.prepare_mail_drafts !== false}
          disabled={busy}
          onCheckedChange={(checked) => patch({ prepare_mail_drafts: checked })}
        />
        <span>{t('prepareMailDrafts')}</span>
      </label>
      <div className={styles.activityOption}>
        <label className={styles.activityOption}>
          <Switch flush data-testid="fact-check-switch" checked={draft.fact_check !== false} disabled={busy}
            onCheckedChange={(checked) => patch({ fact_check: checked })} />
          <span>{t('factCheck')}</span>
        </label>
        <InfoPopover label={t('factCheckInfoLabel')} triggerProps={{ 'data-testid': 'fact-check-info' }}>
          <p>{t('factCheckInfo')}</p>
          {(data.fact_check_examples ?? []).map(({ kind, status, statement, quote }) => (
            <Fragment key={kind}>
              <p>{t('factCheckExampleBefore', { statement })}</p>
              <p>{t('factCheckExampleAfter', { status: t(`factCheckStatus.${status}`) })}</p>
              {quote ? <p>{t('factCheckExampleQuote', { quote })}</p> : null}
            </Fragment>
          ))}
        </InfoPopover>
      </div>
      <section className={styles.field}>
        <h3 className={styles.fieldLabel}>{t('deltaSources')}</h3>
        {(['mail', 'tasks', 'knowledge', 'activity'] as const).map((source) => (
          <label key={source} className={styles.activityOption}>
            <Checkbox
              checked={draft.delta_sources[source]}
              disabled={busy}
              onCheckedChange={(checked) =>
                patch({ delta_sources: { ...draft.delta_sources, [source]: checked === true } })
              }
            />
            <span>{t(source)}</span>
          </label>
        ))}
        <Accordion type="multiple">
          <AccordionItem value="coverage">
            <AccordionTrigger>{t('coverageDetails')}</AccordionTrigger>
            <AccordionContent contentClassName={styles.disclosureBody}>
              <p>{t('partialCoverage')}</p>
              {(['mail', 'tasks', 'knowledge', 'activity'] as const).map((source) => (
                <p key={source}>{t(`${source}Coverage`)}</p>
              ))}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </section>
      <Accordion type="multiple">
        <AccordionItem value="tools">
          <AccordionTrigger>{t('advancedTools')}</AccordionTrigger>
          <AccordionContent contentClassName={styles.disclosureBody}>
            <p>{t('toolsHint')}</p>
            <p>
              {t('effectiveModel')}: {data.effective_model.model ?? t('unavailable')}
            </p>
            <p>{t('revision', { revision: data.config_revision })}</p>
            <Input
              type="search"
              aria-label={t('searchTools')}
              placeholder={t('searchTools')}
              value={search}
              leadingAdornment={<SaraIcon name="action.search" size="sm" decorative />}
              onChange={(e) => setSearch(e.target.value)}
            />
            <p className={styles.hint}>
              {t('toolCount', { shown: tools.length, total: data.effective_tools.length })}
            </p>
            <div className={styles.toolList}>
              {tools.length === 0 ? (
                <StateNotice kind="filteredEmpty" message={t('noTools')} />
              ) : (
                Object.entries(proactiveToolGroups).map(([group, names]) => {
                  const groupTools = tools.filter(
                    (tool) =>
                      names.some((name) => name === tool.name) ||
                      (group === 'background' && !knownTools.has(tool.name))
                  )
                  return groupTools.length === 0 ? null : (
                    <section
                      key={group}
                      className={styles.field}
                      aria-labelledby={`proactive-tools-${group}`}
                    >
                      <h3 id={`proactive-tools-${group}`} className={styles.fieldLabel}>
                        {t(`toolGroups.${group}`)}
                      </h3>
                      {group === 'write' ? <p className={styles.hint}>{t('chatOnlyNotes')}</p> : null}
                      {group === 'documents' ? (
                        <label className={styles.activityOption}>
                          <Switch
                            flush
                            checked={documentsAllowed}
                            disabled={busy}
                            aria-describedby="proactive-documents-hint"
                            onCheckedChange={(checked) =>
                              patch({
                                tool_denylist: checked
                                  ? draft.tool_denylist.filter(
                                      (name) => !documentTools.some((document) => document === name)
                                    )
                                  : [...new Set([...draft.tool_denylist, ...documentTools])],
                              })
                            }
                          />
                          <span>{t('createDocuments')}</span>
                        </label>
                      ) : null}
                      {group === 'documents' ? (
                        <p id="proactive-documents-hint" className={styles.hint}>{t('documentsSwitchHint')}</p>
                      ) : null}
                      {groupTools.map((tool) => (
                        chatOnlyTools.includes(tool.name) ? null : (
                        <div key={tool.name} className={styles.toolRow}>
                          <label className={styles.toolOption}>
                            <Checkbox
                              checked={
                                !draft.tool_denylist.includes(tool.name) &&
                                tool.available &&
                                !tool.blocked_by_platform
                              }
                              disabled={busy || tool.blocked_by_platform || !tool.available}
                              onCheckedChange={(checked) =>
                                patch({
                                  tool_denylist:
                                    checked === true
                                      ? draft.tool_denylist.filter((name) => name !== tool.name)
                                      : [...new Set([...draft.tool_denylist, tool.name])],
                                })
                              }
                            />
                            <strong>{toolLabel(tool.name)}</strong>
                          </label>
                          <Accordion type="multiple">
                            <AccordionItem value={tool.name}>
                              <AccordionTrigger>{t('toolDetails')}</AccordionTrigger>
                              <AccordionContent contentClassName={styles.disclosureBody}>
                                {t.has(`tools.${tool.name}.details`) ? (
                                  <p>{t(`tools.${tool.name}.details`)}</p>
                                ) : null}
                                <p>
                                  {tool.blocked_by_platform || !tool.available
                                    ? t('platformUnavailable')
                                    : draft.tool_denylist.includes(tool.name)
                                      ? t('userBlocked')
                                      : t('allowed')}
                                </p>
                                {tool.reason_code &&
                                tool.reason_code !== 'proactive_user_denied' &&
                                t.has(`toolReasons.${tool.reason_code}`) ? (
                                  <p>{t(`toolReasons.${tool.reason_code}`)}</p>
                                ) : null}
                              </AccordionContent>
                            </AccordionItem>
                          </Accordion>
                        </div>
                        )
                      ))}
                    </section>
                  )
                })
              )}
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  )
}
