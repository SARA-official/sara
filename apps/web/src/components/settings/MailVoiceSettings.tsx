'use client'

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert, Button, Card, Combobox, InfoButton, InfoPopover, Input, Skeleton, Textarea, Tooltip, TooltipContent, TooltipProvider,
  TooltipTrigger, cn,
} from '@/design-system'
import { getContactsEnhanced, type ContactListResponse } from '@/lib/api/contacts'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import {
  getMailVoiceSettings, updateMailVoiceSettings, getMailVoiceProfile, previewMailCompose,
  MailComposeApiError, type MailVoiceProfile, type MailVoiceProfileUpdate, type MailVoiceSettings as Settings,
  type MailComposeResult,
} from '@/lib/api/mail-compose'
import { isWorkspaceAdminTenant } from './settings-route-policy'
import { OutboundGateSettings } from './OutboundGateSettings'
import { SettingsPageFrame, SettingsNotice } from './shared/SettingsPageFrame'
import {
  SettingsGroup, BlockRow, InlineRow, SelectControl,
} from './shared/SettingsControls'
import styles from './AiSettings.module.css'

const blankProfile = (): MailVoiceProfile => ({ formality: 'unknown', salutation: '', closing: '', known_fields: { salutation: false, closing: false } })
type ProfileField = 'salutation' | 'closing' | 'owner_instruction' | 'tone_note' | 'formality'
type SaveKind = 'rules' | 'profile' | 'tone'
type Feedback = { kind: SaveKind; tone: 'success' | 'error'; text: string }
type ContactPerson = ContactListResponse['people'][number]
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

const CONTACT_SEARCH_DEBOUNCE_MS = 250
const CONTACT_RESULT_LIMIT = 20
const VISIBLE_SUBJECTS = 5

function editableProfileText(value: string) {
  return ['unknown', 'unbekannt'].includes(value.trim().toLocaleLowerCase()) ? '' : value
}

function localizeToneAssessment(note: string, labels: Record<string, string>) {
  const knownKeys = Object.keys(labels).filter(Boolean)
  if (!knownKeys.length) return note
  const keyPattern = knownKeys.join('|')
  const tokenPattern = new RegExp(`(^|[^\\p{L}\\p{N}_])(${keyPattern})(?=$|[^\\p{L}\\p{N}_])`, 'gu')
  return note.replace(tokenPattern, (_match, prefix: string, key: string) => `${prefix}${labels[key]}`)
}

type Preview = { recipient: string; intent: string; result?: MailComposeResult; error?: string; loading?: boolean }

/** The outcome of the last save, shown in the row of the button that caused it. */
function FeedbackLine({ feedback, kind, stale, onReload, reloadLabel, conflictText }: {
  feedback: Feedback | null; kind: SaveKind; stale: boolean; onReload: () => void; reloadLabel: string; conflictText: string
}) {
  if (!feedback || feedback.kind !== kind) return null
  if (stale) return <Alert tone="danger" density="compact" icon="status.error">
    <div className={styles.between}>
      <span>{conflictText}</span>
      <Button variant="neutral" size="sm" onClick={onReload}>{reloadLabel}</Button>
    </div>
  </Alert>
  return feedback.tone === 'success'
    ? <p role="status" className={styles.help}>{feedback.text}</p>
    : <Alert tone="danger" density="compact" icon="status.error" description={feedback.text} />
}

/** Label and hint on the left, the action at the right end, also when it wraps below on narrow widths. */
function SaveRow({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <InlineRow label={label} hint={hint} wide={false} alignEnd>{children}</InlineRow>
}

/** The rules that always apply, as an info icon in the card header. Hover, focus and tap open it. */
function FixedRulesInfo({ label, title, items }: { label: string; title: string; items: string[] }) {
  const [open, setOpen] = useState(false)
  const pointerStartedOpen = useRef<boolean | null>(null)
  return <TooltipProvider delayDuration={150}>
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild appearance="bare">
        <InfoButton aria-label={label}
          // WebKit focuses (and opens) after touch pointerup but before click.
          // Toggle the state at pointerdown, before that focus or Radix closes it.
          onPointerDown={() => { pointerStartedOpen.current = open }}
          onClick={event => {
            event.preventDefault()
            const wasOpen = pointerStartedOpen.current
            pointerStartedOpen.current = null
            setOpen(value => !(wasOpen ?? value))
          }} />
      </TooltipTrigger>
      <TooltipContent side="bottom" align="end" collisionPadding={16}>
        <p>{title}</p>
        <ul className={styles.list}>{items.map(item => <li key={item}>{item}</li>)}</ul>
      </TooltipContent>
    </Tooltip>
  </TooltipProvider>
}

function mailSubject(example: { metadata: Record<string, unknown> }, fallback: string) {
  return typeof example.metadata.subject === 'string' ? example.metadata.subject : fallback
}

/** Contact search (server-side, as you type) and a plain email address, as two rows. */
function RecipientPicker({ onAdd, disabled }: { onAdd: (email: string) => void; disabled: boolean }) {
  const t = useTranslations('settings.mailVoice')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [people, setPeople] = useState<ContactPerson[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [email, setEmail] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), CONTACT_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [search])
  useEffect(() => {
    let active = true
    setLoading(true); setError(null)
    void getContactsEnhanced({ activity: 'all', ...(query ? { search: query } : {}), page: 1, pageSize: CONTACT_RESULT_LIMIT })
      .then(value => { if (active) setPeople(value.people) })
      .catch(cause => { if (active) { setPeople([]); setError(errorMessage(cause)) } })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [query])
  const searching = loading || search.trim() !== query
  const addEmail = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (email.trim()) { onAdd(email.trim().toLowerCase()); setEmail(''); setSearch('') }
  }
  return <>
    <BlockRow htmlFor="mail-contact-search" label={t('contactSearchLabel')}>
      <Combobox id="mail-contact-search" size="sm" value={null} inputValue={search} onInputValueChange={setSearch}
        label={t('contactSearchLabel')} searchLabel={t('contactSearch')}
        shouldFilter={false} optionsLoading={searching} loadingMessage={t('contactSearching')}
        placeholder={t('contactSearch')} searchPlaceholder={t('contactSearch')}
        emptyMessage={t('noContacts')} disabled={disabled}
        aria-describedby={error ? 'mail-contact-error' : undefined}
        options={(searching ? [] : people).map(contact => ({ value: contact.id,
          label: `${contact.first_name ?? ''} ${contact.last_name ?? ''}`.trim() || (contact.contacts?.email ?? ''),
          description: contact.contacts?.email || t('noEmail'),
          searchText: `${contact.first_name ?? ''} ${contact.last_name ?? ''} ${contact.contacts?.email ?? ''}` }))}
        onValueChange={id => {
          const address = people.find(contact => contact.id === id)?.contacts?.email
          if (address) { onAdd(address.trim().toLowerCase()); setSearch('') }
          else setError(t('noEmail'))
        }} />
      {error ? <Alert id="mail-contact-error" tone="danger" density="compact" icon="status.error" description={error} /> : null}
    </BlockRow>
    <BlockRow htmlFor="mail-recipient-email" label={t('emailFallbackLabel')}>
      <form onSubmit={addEmail} className={styles.fieldAction}>
        <Input id="mail-recipient-email" size="sm" type="email" required value={email} disabled={disabled}
          placeholder={t('emailPlaceholder')} onChange={event => setEmail(event.target.value)} />
        <div className={styles.fixed}><Button type="submit" variant="secondary" size="sm" disabled={disabled}>{t('addRecipient')}</Button></div>
      </form>
    </BlockRow>
  </>
}

export function MailVoiceSettings() {
  const t = useTranslations('settings.mailVoice')
  const [settings, setSettings] = useState<Settings | null>(null)
  const [canEdit, setCanEdit] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [instruction, setInstruction] = useState('')
  const [allSubjects, setAllSubjects] = useState(false)
  const [supportingReadSeconds, setSupportingReadSeconds] = useState('60')
  const supportingTimeoutMs = Number(supportingReadSeconds) * 1000
  const validSupportingTimeout = Number.isSafeInteger(supportingTimeoutMs) && supportingTimeoutMs > 0 && supportingTimeoutMs <= 2_147_483_647
  const [rules, setRules] = useState<string[]>([])
  const [saving, setSaving] = useState<SaveKind | null>(null)
  const [stale, setStale] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [recipients, setRecipients] = useState<string[]>([])
  const [recipient, setRecipient] = useState('')
  const [profile, setProfile] = useState<MailVoiceProfile>(blankProfile)
  const [profileTouched, setProfileTouched] = useState<Partial<Record<ProfileField, boolean>>>({})
  const [profileResult, setProfileResult] = useState<MailComposeResult | null>(null)
  const [evidence, setEvidence] = useState<MailComposeResult['evidence'][]>([])
  const [profileBusy, setProfileBusy] = useState(false)
  const [readingMore, setReadingMore] = useState(false)
  const [profileError, setProfileError] = useState<string | null>(null)
  const [intent, setIntent] = useState('')
  const [previews, setPreviews] = useState<Preview[]>([])
  const [previewBusy, setPreviewBusy] = useState(false)
  const profileRequest = useRef<AbortController | null>(null)
  const previewRequest = useRef<AbortController | null>(null)
  const [profileRetry, setProfileRetry] = useState<{ recipient: string; cursor?: string } | null>(null)
  const modelError = (cause: unknown) => cause instanceof MailComposeApiError && cause.code === 'MAIL_COMPOSE_TIMEOUT'
    ? t('requestTimedOut') : errorMessage(cause)
  useEffect(() => () => { profileRequest.current?.abort(); previewRequest.current?.abort() }, [])
  const isSaving = saving !== null

  const load = async () => {
    setLoading(true); setLoadError(null)
    try {
      const [value, tenant] = await Promise.all([getMailVoiceSettings(), getCurrentTenant()])
      setSettings(value); setInstruction(value.instruction.effective_text); setRules(value.rules); setSupportingReadSeconds(String((value.supporting_read_timeout_ms ?? 60_000) / 1000))
      setCanEdit(isWorkspaceAdminTenant(tenant)); setStale(false); setFeedback(null)
      setRecipient(''); setProfile(blankProfile()); setProfileTouched({}); setProfileResult(null); setEvidence([]); setAllSubjects(false)
    } catch (cause) { setLoadError(errorMessage(cause)) }
    finally { setLoading(false) }
  }
  useEffect(() => { void load() }, [])
  const choose = (email: string) => {
    profileRequest.current?.abort(); previewRequest.current?.abort()
    setProfileBusy(false); setPreviewBusy(false); setPreviews([]); setProfileRetry(null)
    setRecipient(email); setProfile(settings?.profiles[email] ?? blankProfile())
    setProfileTouched({})
    setProfileResult(null); setEvidence([]); setAllSubjects(false); setProfileError(null)
    setFeedback(current => current?.kind === 'rules' ? current : null)
  }
  const addRecipient = (email: string) => {
    setRecipients(current => current.includes(email) ? current : [...current, email])
    choose(email)
  }
  const save = async (kind: SaveKind, profileOverrides: Partial<MailVoiceProfileUpdate> = {}) => {
    if (!settings || !canEdit || stale) return
    setSaving(kind); setFeedback(null)
    try {
      const profiles: Record<string, MailVoiceProfileUpdate> = {}
      if (kind !== 'rules') {
        for (const [email, savedProfile] of Object.entries(settings.profiles)) {
          profiles[email] = { formality: savedProfile.formality }
        }
        profiles[recipient] = {
          formality: profile.formality,
          ...(profileTouched.salutation ? { salutation: profile.salutation } : {}),
          ...(profileTouched.closing ? { closing: profile.closing } : {}),
          ...(profileTouched.owner_instruction ? { owner_instruction: profile.owner_instruction ?? '' } : {}),
          ...(profileTouched.tone_note ? { tone_note: profile.tone_note ?? '' } : {}),
          ...profileOverrides,
        }
      }
      const result = await updateMailVoiceSettings({ expected_revision: settings.revision,
        ...(kind === 'rules' ? { instruction, rules, supporting_read_timeout_ms: supportingTimeoutMs } : { profiles }) })
      setSettings(result)
      if (kind === 'rules') { setInstruction(result.instruction.effective_text); setRules(result.rules); setSupportingReadSeconds(String(result.supporting_read_timeout_ms / 1000)) }
      else { setProfile(result.profiles[recipient] ?? blankProfile()); setProfileTouched({}) }
      setFeedback({ kind, tone: 'success', text: kind === 'rules' ? t('saved') : kind === 'tone' ? t('suggestion.adopted') : t('profileConfirmed') })
    } catch (cause) {
      if (cause instanceof MailComposeApiError && cause.status === 409) setStale(true)
      if (cause instanceof MailComposeApiError && cause.status === 403) setCanEdit(false)
      setFeedback({ kind, tone: 'error', text: errorMessage(cause) })
    } finally { setSaving(null) }
  }
  const propose = async (cursor?: string, forRecipient = recipient) => {
    if (!forRecipient) return
    profileRequest.current?.abort()
    const controller = new AbortController()
    profileRequest.current = controller
    setProfileBusy(true); setReadingMore(Boolean(cursor)); setProfileError(null); setProfileRetry(null)
    try {
      const result = await getMailVoiceProfile(forRecipient, cursor, { signal: controller.signal })
      if (controller.signal.aborted) return
      setProfileResult(result)
      setEvidence(current => cursor ? [...current, result.evidence] : [result.evidence])
      if (!cursor) {
        setProfile(current => ({
          ...result.profile,
          ...(profileTouched.formality ? { formality: current.formality } : {}),
          ...(profileTouched.salutation ? { salutation: current.salutation } : {}),
          ...(profileTouched.closing ? { closing: current.closing } : {}),
          owner_instruction: current.owner_instruction,
          tone_note: current.tone_note,
          tone_note_source: current.tone_note_source,
          known_fields: {
            salutation: profileTouched.salutation ? Boolean(current.salutation.trim()) : result.profile.known_fields?.salutation === true,
            closing: profileTouched.closing ? Boolean(current.closing.trim()) : result.profile.known_fields?.closing === true,
          },
        }))
        setProfileTouched(current => ({
          ...current,
          formality: current.formality || result.profile.formality !== 'unknown',
          salutation: current.salutation || result.profile.known_fields?.salutation === true,
          closing: current.closing || result.profile.known_fields?.closing === true,
        }))
      }
    } catch (cause) {
      if (!controller.signal.aborted) { setProfileError(modelError(cause)); setProfileRetry({ recipient: forRecipient, cursor }) }
    } finally { if (!controller.signal.aborted) setProfileBusy(false) }
  }
  const test = async (addresses = [...recipients], requestedIntent = intent, retry = false) => {
    previewRequest.current?.abort()
    const controller = new AbortController()
    previewRequest.current = controller
    setPreviewBusy(true)
    const pending = addresses.map(address => ({ recipient: address, intent: requestedIntent, loading: true }))
    setPreviews(current => retry ? current.map(item => pending.find(next => next.recipient === item.recipient) ?? item) : pending)
    await Promise.all(addresses.map(async address => {
      let next: Preview
      try { next = { recipient: address, intent: requestedIntent, result: await previewMailCompose(address, requestedIntent, { signal: controller.signal }) } }
      catch (cause) { next = { recipient: address, intent: requestedIntent, error: modelError(cause) } }
      if (!controller.signal.aborted) setPreviews(current => current.map(item => item.recipient === address ? next : item))
    }))
    if (!controller.signal.aborted) setPreviewBusy(false)
  }
  const profileLocked = profileResult?.contact_formality === 'du' || profileResult?.contact_formality === 'Sie'
  const dirty = settings && (instruction !== settings.instruction.effective_text || JSON.stringify(rules) !== JSON.stringify(settings.rules) || supportingTimeoutMs !== (settings.supporting_read_timeout_ms ?? 60_000))
  const emptyRule = rules.some(rule => !rule.trim())

  const profileDirty = Boolean(recipient && Object.values(profileTouched).some(Boolean))
  const storedToneNote = profile.tone_note ?? ''
  const toneProposal = profileResult?.profile.tone_note_source === 'model' ? profileResult.profile.tone_note ?? '' : ''
  const examples = evidence.flatMap(page => page.examples)
  const moreExamplesToken = evidence.at(-1)?.continuation.token ?? null

  const fixedRuleLabels: Record<string, string> = {
    user_identity: t('fixedRule.userIdentity'),
    facts_and_intent_only: t('fixedRule.factsAndIntent'),
    no_chat_personality: t('fixedRule.noChatPersonality'),
  }
  const fixedRuleItems = settings
    ? settings.fixed_rules.length
      ? settings.fixed_rules.map(rule => fixedRuleLabels[rule] ?? t('unknownFixedRule'))
      : [t('fixedRulesNotReported')]
    : []
  const sendPermissionText = settings?.send_permission.mode === 'manual_approval' &&
    settings.send_permission.method === 'POST' && settings.send_permission.path === '/api/outbound/send'
      ? t('sendPermission.manualApproval')
      : settings?.send_permission
        ? t('sendPermission.other', { mode: settings.send_permission.mode, method: settings.send_permission.method, path: settings.send_permission.path })
        : settings ? t('sendPermission.notReported') : ''
  const baseToneOptions: Record<string, string> = {
    direct_analytical: t('baseToneOptions.direct_analytical'),
    friendly_supportive: t('baseToneOptions.friendly_supportive'),
    brief_bullets: t('baseToneOptions.brief_bullets'),
    detailed_reasoning: t('baseToneOptions.detailed_reasoning'),
    formal_precise: t('baseToneOptions.formal_precise'),
  }
  const baseTone = profileResult?.base_communication_tone
    ? baseToneOptions[profileResult.base_communication_tone] ?? t('baseToneUnknown')
    : null
  const formalityHint = profileLocked ? t('formalityFrom.contact')
    : profileResult ? t(`formalityFrom.${profileResult.formality_source}`)
      : recipient && settings?.profiles[recipient] ? t('formalityFrom.confirmed_profile') : undefined
  const feedbackLine = (kind: SaveKind) => <FeedbackLine feedback={feedback} kind={kind} stale={stale}
    onReload={() => void load()} reloadLabel={t('reloadDiscard')} conflictText={t('conflict')} />
  const rulesSaveHint: ReactNode = !canEdit ? t('readOnlyShort') : emptyRule ? t('rulesSaveHint.emptyRule')
    : !dirty ? t('rulesSaveHint.noChanges') : undefined
  const profileSaveHint: ReactNode = !canEdit ? t('readOnlyShort') : !profileDirty ? t('profileSaveHint.noChanges') : undefined
  const previewHint = !recipients.length ? t('previewHint.noRecipients') : !intent.trim() ? t('previewHint.noIntent')
    : dirty || profileDirty ? t('unsavedRules') : undefined
  const fieldsDisabled = !canEdit || isSaving || profileBusy

  return <SettingsPageFrame title={t('title')} description={t('description')}>
    {loading ? <SettingsNotice kind="loading" message={t('loading')} /> : loadError ?
      <SettingsNotice kind="error" message={loadError} retryLabel={t('reload')} onRetry={() => void load()} /> : settings ? <>
      {!canEdit ? <p role="note" className={styles.help}>{t('readOnly')}</p> : null}

      {canEdit ? <OutboundGateSettings /> : null}

      <SettingsGroup wrapDescription title={t('rulesTitle')} description={t('rulesDescription')}
        headerAction={<FixedRulesInfo label={t('fixedRulesInfo')} title={t('fixedRulesTitle')} items={[...fixedRuleItems, sendPermissionText]} />}>
        <BlockRow htmlFor="mail-instruction" label={t('instruction')}>
          <Textarea size="sm" id="mail-instruction" rows={5} value={instruction} disabled={!canEdit || isSaving} onChange={event => setInstruction(event.target.value)} />
        </BlockRow>
        <BlockRow label={t('rules')} hint={t('rulesHint')}>
          <fieldset disabled={!canEdit || isSaving} className={styles.stack}>
            {rules.length === 0 ? <p className={styles.help}>{t('noRules')}</p> : rules.map((rule, index) => <div key={index} className={styles.fieldActionTop}>
              <Textarea size="sm" aria-label={t('ruleNumber', { number: index + 1 })} rows={2} value={rule} onChange={event => setRules(current => current.map((item, i) => i === index ? event.target.value : item))} />
              <Button variant="ghost" size="sm" iconOnly icon="action.delete" aria-label={t('removeRule', { number: index + 1 })} disabled={!canEdit || isSaving} onClick={() => setRules(current => current.filter((_, i) => i !== index))} />
            </div>)}
          </fieldset>
          <div><Button variant="secondary" size="sm" leadingIcon="action.create" disabled={!canEdit || isSaving} onClick={() => setRules(current => [...current, ''])}>{t('addRule')}</Button></div>
        </BlockRow>
        <BlockRow htmlFor="mail-supporting-read-timeout" label={t('supportingReadTimeout.label')} hint={t('supportingReadTimeout.hint')}>
          <Input id="mail-supporting-read-timeout" size="sm" type="number" min="0.001" max="2147483.647" step="0.001"
            value={supportingReadSeconds} disabled={!canEdit || isSaving}
            aria-invalid={!validSupportingTimeout} onChange={event => setSupportingReadSeconds(event.target.value)} />
          {!validSupportingTimeout ? <p role="alert" className={cn(styles.help, styles.danger)}>{t('supportingReadTimeout.invalid')}</p> : null}
        </BlockRow>
        <SaveRow label={t('saveRules')} hint={feedback?.kind === 'rules' ? undefined : rulesSaveHint}>
          <Button variant="primary" size="sm" loading={saving === 'rules'} disabled={!canEdit || isSaving || stale || !dirty || emptyRule || !validSupportingTimeout} onClick={() => void save('rules')}>{t('save')}</Button>
        </SaveRow>
        {feedback?.kind === 'rules' ? <div className={styles.feedbackRow}>{feedbackLine('rules')}</div> : null}
      </SettingsGroup>

      <SettingsGroup wrapDescription title={t('recipientsTitle')} description={t('recipientsDescription')}>
        <RecipientPicker onAdd={addRecipient} disabled={profileBusy || isSaving} />
        {Object.keys(settings.profiles).length ? <BlockRow htmlFor="mail-saved-profiles" label={t('savedProfiles')}>
          <Combobox id="mail-saved-profiles" size="sm" label={t('savedProfiles')} searchLabel={t('savedProfilesSearch')} options={Object.keys(settings.profiles).map(email => ({ value: email, label: email }))} value={recipient || null} onValueChange={email => { if (email) addRecipient(email) }}
            placeholder={t('savedProfilesPlaceholder')} searchPlaceholder={t('savedProfilesSearch')} emptyMessage={t('noSavedProfiles')}
            disabled={profileBusy || isSaving} />
        </BlockRow> : null}
        <BlockRow label={t('selectedRecipients')} hint={recipients.length > 1 ? t('selectedRecipientsHint') : undefined}>
          {recipients.length === 0 ? <p className={styles.help}>{t('noRecipients')}</p> : <ul className={cn(styles.plainList, styles.chips)}>{recipients.map(address => {
            const active = recipient === address
            return <li key={address} className={styles.chip} data-active={active || undefined}>
              <Button variant="ghost" size="xs" disabled={profileBusy || isSaving} aria-pressed={active}
                onClick={() => choose(address)}>{address}</Button>
              <Button variant="ghost" size="xs" iconOnly icon="action.close"
                aria-label={t('removeRecipient', { email: address })} disabled={profileBusy || previewBusy || isSaving}
                onClick={() => { setRecipients(current => current.filter(item => item !== address)); if (recipient === address) choose('') }} />
            </li>
          })}</ul>}
        </BlockRow>
      </SettingsGroup>

      {recipient ? <SettingsGroup wrapDescription title={t('profileTitle', { email: recipient })} description={t('profileDescription')}>
        <BlockRow label={t('suggestion.title')} hint={profileTouched.owner_instruction ? t('ownerInstructionUnsaved') : undefined}>
          {profileBusy && !profileResult ? <div role="status" aria-label={t('suggestion.reading')} className={styles.stackTight}>
            <Skeleton size="sm" /><Skeleton size="sm" /></div>
            : !profileResult && !profileError ? <p className={styles.help}>{t('suggestion.empty')}</p> : null}
          {profileError ? <Alert tone="danger" density="compact" icon="status.error" description={`${t('profileError')}: ${profileError}`} /> : null}
          {profileResult ? <>
            {toneProposal
              ? <Card size="sm"><p className={cn(styles.text, styles.pre)}>{localizeToneAssessment(toneProposal, baseToneOptions)}</p></Card>
              : <p className={styles.help}>{t('suggestion.noTone')}</p>}
            <div className={styles.stackTight}>
              <p className={styles.help}>{baseTone
                ? t('suggestion.basisWithTone', { count: examples.length, tone: baseTone })
                : t('suggestion.basis', { count: examples.length })}</p>
              {examples.length ? <ul className={cn(styles.text, styles.list)}>
                {examples.slice(0, VISIBLE_SUBJECTS).map((example, i) => <li key={i}>{mailSubject(example, t('untitledMail'))}</li>)}
              </ul> : null}
              {examples.length > VISIBLE_SUBJECTS ? <div>
                <Button variant="ghost" appearance="link" flush aria-expanded={allSubjects} onClick={() => setAllSubjects(value => !value)}>
                  {t('suggestion.moreSubjects', { count: examples.length - VISIBLE_SUBJECTS })}</Button>
              </div> : null}
              {allSubjects && examples.length > VISIBLE_SUBJECTS ? <ul className={cn(styles.text, styles.list)}>
                {examples.slice(VISIBLE_SUBJECTS).map((example, i) => <li key={i}>{mailSubject(example, t('untitledMail'))}</li>)}
              </ul> : null}
            </div>
          </> : null}
          {storedToneNote || profileTouched.tone_note ? <div className={styles.stackTight}>
            <div className={styles.between}>
              <label htmlFor="mail-tone-note" className={styles.name}>
                {profile.tone_note_source === 'legacy_unknown' ? t('legacyToneNote') : t('toneNote.label')}</label>
              {storedToneNote ? <Button variant="danger" size="xs" disabled={fieldsDisabled} onClick={() => {
                setProfile(current => ({ ...current, tone_note: '' }))
                setProfileTouched(current => ({ ...current, tone_note: true }))
              }}>{t('toneNote.clear')}</Button> : null}
            </div>
            <Textarea size="sm" id="mail-tone-note" rows={3} value={storedToneNote} disabled={fieldsDisabled}
              aria-describedby="mail-tone-note-hint" onChange={event => {
                setProfile(current => ({ ...current, tone_note: event.target.value }))
                setProfileTouched(current => ({ ...current, tone_note: true }))
              }} />
            <p id="mail-tone-note-hint" className={styles.help}>{profile.tone_note_source === 'owner' ? t('ownerToneNoteHint') : profile.tone_note_source === 'legacy_unknown' ? t('legacyToneNoteHint') : t('toneNote.hint')}</p>
          </div> : null}
          {feedbackLine('tone')}
          <div className={styles.actions}>
            {profileError && profileRetry ? <Button variant="ghost" size="sm" disabled={profileBusy} onClick={() => void propose(profileRetry.cursor, profileRetry.recipient)}>{t('retrySameRequest')}</Button> : null}
            {profileResult && moreExamplesToken && !profileError ? <Button variant="ghost" size="sm" loading={profileBusy && readingMore} disabled={isSaving || (profileBusy && !readingMore)} onClick={() => void propose(moreExamplesToken)}>{t('suggestion.moreMails')}</Button> : null}
            <Button variant="secondary" size="sm" loading={profileBusy && !readingMore} disabled={(profileBusy && readingMore) || isSaving} onClick={() => void propose()}>{profileResult ? t('suggestion.again') : t('suggestion.propose')}</Button>
            {toneProposal && toneProposal !== storedToneNote ? <Button variant="primary" size="sm" loading={saving === 'tone'} disabled={!canEdit || isSaving || profileBusy || stale} onClick={() => void save('tone', { tone_note: toneProposal })}>{t('suggestion.adopt')}</Button> : null}
          </div>
        </BlockRow>
        <InlineRow htmlFor="mail-formality" label={t('formality')} hint={formalityHint}>
          <SelectControl id="mail-formality" value={profile.formality} disabled={fieldsDisabled || profileLocked}
            options={[{ value: 'unknown', label: t('unknown') }, { value: 'du', label: 'Du' }, { value: 'Sie', label: 'Sie' }]}
            onChange={value => { setProfile(current => ({ ...current, formality: value as MailVoiceProfile['formality'] })); setProfileTouched(current => ({ ...current, formality: true })) }} />
        </InlineRow>
        <div className={styles.pair}>
          {(['salutation', 'closing'] as const).map(field => <BlockRow key={field} htmlFor={`mail-${field}`} label={t(field)} hint={!profile.known_fields?.[field] ? t('unknownFieldHint') : undefined}>
            <Textarea size="sm" id={`mail-${field}`} rows={2} placeholder={field === 'salutation' ? t('salutationPlaceholder') : t('closingPlaceholder')} value={profile[field]} disabled={fieldsDisabled} onChange={event => {
              const value = editableProfileText(event.target.value)
              setProfile(current => ({ ...current, [field]: value, known_fields: { salutation: current.known_fields?.salutation ?? false, closing: current.known_fields?.closing ?? false, [field]: Boolean(value.trim()) } }))
              setProfileTouched(current => ({ ...current, [field]: true }))
            }} />
          </BlockRow>)}
        </div>
        <BlockRow htmlFor="mail-owner-instruction" label={t('ownerInstruction')} hint={t('ownerInstructionHint')}>
          <Textarea size="sm" id="mail-owner-instruction" rows={3} value={profile.owner_instruction ?? ''} disabled={fieldsDisabled} onChange={event => {
            setProfile(current => ({ ...current, owner_instruction: event.target.value }))
            setProfileTouched(current => ({ ...current, owner_instruction: true }))
          }} />
        </BlockRow>
        <SaveRow label={t('confirmDescription')} hint={feedback?.kind === 'profile' ? undefined : profileSaveHint}>
          <Button variant="primary" size="sm" loading={saving === 'profile'} disabled={!canEdit || isSaving || profileBusy || stale || !profileDirty} onClick={() => void save('profile')}>{t('confirmProfile')}</Button>
        </SaveRow>
        {feedback?.kind === 'profile' ? <div className={styles.feedbackRow}>{feedbackLine('profile')}</div> : null}
      </SettingsGroup> : null}

      <SettingsGroup wrapDescription title={t('testTitle')} description={t('testDescription')} footnote={t('previewOnly')}>
        <BlockRow htmlFor="mail-intent" label={t('intent')}>
          <Textarea size="sm" id="mail-intent" rows={3} value={intent} onChange={event => setIntent(event.target.value)} />
          <div className={styles.between}>
            <p className={styles.help}>{previewHint}</p>
            <Button className={styles.pushEnd} variant="primary" size="sm" loading={previewBusy} disabled={previewBusy || !recipients.length || !intent.trim()} onClick={() => void test()}>{t('previewAction', { count: recipients.length || 1 })}</Button>
          </div>
        </BlockRow>
        {previews.map(preview => <BlockRow key={preview.recipient} label={preview.recipient}>
          {preview.loading ? <div role="status" aria-label={t('previewLoading')} className={styles.stackTight}><Skeleton size="sm" /><Skeleton size="sm" /><Skeleton size="sm" /></div>
            : preview.error ? <>
              <Alert tone="danger" density="compact" icon="status.error" description={preview.error} />
              <div className={styles.actions}><Button variant="ghost" size="sm" disabled={previewBusy} onClick={() => void test([preview.recipient], preview.intent, true)}>{t('retrySameRequest')}</Button></div>
            </> : preview.result ? <>
              <p className={styles.strong}>{preview.result.subject}</p>
              <div className={cn(styles.text, styles.pre)}>{preview.result.body_text}</div>
              <div><InfoPopover trigger="text" label={t('previewDetails')}><div className={styles.stackTight}>
                <p>{t('model', { provider: preview.result.provider, model: preview.result.model })}</p>
                <p>{t('previewExampleCount', { count: preview.result.evidence.examples.length })}</p>
                {preview.result.evidence.continuation.token ? <p>{t('previewMoreExamples')}</p> : null}
              </div></InfoPopover></div>
            </> : null}
        </BlockRow>)}
      </SettingsGroup>
    </> : null}
  </SettingsPageFrame>
}
