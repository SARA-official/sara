'use client'

import { useEffect, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent, Button, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { InfoPopover } from '../IntegrationAccountParts'
import { toast } from '@/lib/toast'
import { getMailIndexReleaseSettings, updateMailIndexReleaseSettings, InboundEmailRequestError, isForbidden,
  type MailIndexReleaseView, type MailProcessingLevel } from '@/lib/api/settings-inbound-email'
import styles from './MailIndexSettingsPanel.module.css'

const levels: MailProcessingLevel[] = ['full', 'staged', 'index']
function modesFrom(view: MailIndexReleaseView): Record<string, MailProcessingLevel> {
  return Object.fromEntries(view.accounts.flatMap(account => account.folders.map(folder => [folder.id,
    view.full_folders?.includes(folder.id) ? 'full' : view.folders.includes(folder.id) || !view.saved ? 'staged' : 'index'])))
}

/** Owner projection and the existing revision-checked email setting API; rendering never saves. */
export function MailIndexSettingsPanel() {
  const t = useTranslations('settings.inboundEmail.indexRelease')
  const format = useFormatter()
  const [view, setView] = useState<MailIndexReleaseView | null>(null)
  const [modes, setModes] = useState<Record<string, MailProcessingLevel>>({})
  const [enabled, setEnabled] = useState(false)
  const [daily, setDaily] = useState('20')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<'loadFailed' | 'saveFailed' | 'stale' | 'forbidden' | null>(null)
  const [reload, setReload] = useState(0)
  const busy = useRef(false)
  function adopt(value: MailIndexReleaseView) {
    setView(value); setModes(modesFrom(value)); setEnabled(value.enabled); setDaily(String(value.max_per_day))
  }
  useEffect(() => {
    const controller = new AbortController()
    void getMailIndexReleaseSettings({ signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return
      adopt(value); setError(null)
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return
      setError(isForbidden(failure) ? 'forbidden' : 'loadFailed')
      toast({ title: t('loadFailed'), variant: 'destructive', action:
        <Button variant="secondary" onClick={() => setReload(n => n + 1)}>{t('reload')}</Button> })
    })
    return () => controller.abort()
  }, [reload, t])
  const number = Number(daily)
  const valid = daily.trim() !== '' && Number.isInteger(number) && number >= 0 && number <= 10000
  const initialModes = view ? modesFrom(view) : {}
  const dirty = view !== null && (!view.configured || enabled !== view.enabled || daily !== String(view.max_per_day)
    || Object.keys(modes).some(id => modes[id] !== initialModes[id]))
  const disabled = !view || saving || error === 'forbidden' || !view.cutoff
  async function save() {
    if (!view || busy.current || disabled) return
    if (!valid) { toast({ title: t('invalidDaily'), variant: 'destructive' }); return }
    const folders = Object.keys(modes).filter(id => modes[id] !== 'index').sort()
    if (folders.length > 1000) { toast({ title: t('tooManyFolders'), variant: 'destructive' }); return }
    busy.current = true; setSaving(true)
    try {
      const value = await updateMailIndexReleaseSettings({ settings: { enabled, max_per_day: number, folders,
        full_folders: folders.filter(id => modes[id] === 'full') }, expected_revision: view.revision })
      adopt(value); setError(null); toast({ title: t('saved'), variant: 'confirmation' })
    } catch (failure) {
      if (failure instanceof InboundEmailRequestError && failure.status === 409) {
        // Refresh only the CAS base; preserve every draft choice until an explicit subsequent save.
        try {
          const latest = await getMailIndexReleaseSettings()
          setView(latest)
          setModes(current => ({ ...modesFrom(latest), ...Object.fromEntries(Object.entries(current)
            .filter(([id]) => latest.accounts.some(account => account.folders.some(folder => folder.id === id)))) }))
          setError('stale'); toast({ title: t('stale'), variant: 'destructive' })
        } catch { setError('loadFailed'); toast({ title: t('loadFailed'), variant: 'destructive' }) }
      } else { setError(isForbidden(failure) ? 'forbidden' : 'saveFailed'); toast({ title: t('saveFailed'), variant: 'destructive' }) }
    } finally { busy.current = false; setSaving(false) }
  }
  function picker(value: MailProcessingLevel | '', label: string, change: (level: MailProcessingLevel) => void, inactive = false, controlId?: string) {
    return <Select value={value} onValueChange={level => { if (levels.includes(level as MailProcessingLevel)) change(level as MailProcessingLevel) }} disabled={disabled || inactive}>
      <SelectTrigger id={controlId} aria-label={label} size="md"><SelectValue placeholder={t('allFolders')} /></SelectTrigger>
      <SelectContent>{levels.map(level => <SelectItem key={level} value={level}>{t(`levels.${level}`)}</SelectItem>)}</SelectContent>
    </Select>
  }
  const state = error ? t(error) : !valid ? t('invalidDaily') : !view ? t('loading') : !view.cutoff ? t('noCutoff') : saving ? t('saving')
    : dirty ? t('unsaved') : !view.enabled ? t('off') : view.max_per_day === 0 ? t('quotaZero')
    : !view.folders.length ? t('onlyIndex')
    : view.admitted_today >= view.max_per_day ? t('quotaReached') : t('nextSweep')
  const date = view?.cutoff && Number.isFinite(Date.parse(view.cutoff))
    ? format.dateTime(new Date(view.cutoff), { dateStyle: 'medium' }) : null
  return <SettingsGroup
        padded
        title={t('heading')}
        description={t('scope')}
        data-mail-index-settings
        aria-busy={!view || saving}
        headerAction={<InfoPopover label={t('info')} title={t('heading')} reason={state} rows={[
        { label: t('levels.full'), value: t('fullHelp') }, { label: t('levels.staged'), value: t('stagedHelp') },
        { label: t('levels.index'), value: t('indexHelp') }, { label: t('daily'), value: t('dailyHelp') },
        { label: t('cutoff'), value: date ?? t('noCutoff') },
        { label: t('usedToday'), value: view ? format.number(view.admitted_today) : t('loading') },
        { label: t('overlap'), value: t('overlapHelp') },
      ]}>{error ? <Button variant="secondary" onClick={() => setReload(n => n + 1)}>{t('reload')}</Button> : null}</InfoPopover>}
        wrapDescription
      >
    <form className={styles.form} onSubmit={event => { event.preventDefault(); void save() }}>
      <div className={styles.preferences}>
        <div className={styles.row}>
          <Label htmlFor="mail-index-enabled">{t('enabled')}</Label>
          <Switch id="mail-index-enabled" flush loading={!view} checked={enabled} onCheckedChange={setEnabled} disabled={disabled} />
        </div>
        <div className={styles.row}>
          <Label htmlFor="mail-index-daily">{t('daily')}</Label>
          <div className={styles.numberField}><Input id="mail-index-daily" loading={!view} type="number" min={0} max={10000} step={1} value={view ? daily : ''} onChange={event => setDaily(event.target.value)} disabled={disabled} invalid={!valid} /></div>
        </div>
      </div>
      <Accordion type="single" collapsible disabled={!view || saving}>
        <AccordionItem value="folders">
          <AccordionTrigger>{t('accountsAndFolders')}</AccordionTrigger>
          <AccordionContent><div className={styles.accounts}>
      {view?.accounts.map(account => {
        const values = account.folders.map(folder => modes[folder.id] ?? 'staged')
        const common = values.length && values.every(value => value === values[0]) ? values[0] : ''
        return <section key={account.id} className={styles.account} data-mail-index-account={account.id} aria-label={account.label}>
          <div className={styles.row}>
            <h3 className={styles.accountName} title={account.label}>{account.label}</h3>
            <div className={styles.accountActions}>
              {picker(common, t('accountLevel', { account: account.label }), level => setModes(current => ({ ...current,
                ...Object.fromEntries(account.folders.map(folder => [folder.id, level])) })), !account.folders.length)}
              <InfoPopover label={t('accountInfo', { account: account.label })} reason={!account.folders.length ? t('noFolders') : account.status !== 'active' ? t('accountInactive') : t('accountHelp')} />
            </div>
          </div>
          {view.cutoff ? <p className={styles.description} data-mail-index-classification>{t('classificationCounts', {
            classified: account.classification.classified, excluded: account.classification.excluded,
            inactive: account.classification.excluded_by_reason.inactive_account,
            hidden: account.classification.excluded_by_reason.hidden_sender,
            noAi: account.classification.excluded_by_reason.no_ai_usage,
            private: account.classification.excluded_by_reason.private, open: account.classification.open,
          })}</p> : null}
          {account.folders.map(folder => <div key={folder.id} className={styles.row} data-mail-index-folder={folder.id}>
            <Label htmlFor={`mail-index-control-${folder.id}`} className={styles.folderName} title={folder.name || t('unnamedFolder')} id={`mail-index-label-${folder.id}`}>{folder.name || t('unnamedFolder')}</Label>
            {picker(modes[folder.id] ?? 'staged', t('folderLevel', { folder: folder.name || t('unnamedFolder') }), level => setModes(current => ({ ...current, [folder.id]: level })), false, `mail-index-control-${folder.id}`)}
          </div>)}
        </section>
      })}
      {view && !view.accounts.length ? <InfoPopover label={t('info')} reason={t('noAccounts')} /> : null}
          </div></AccordionContent>
        </AccordionItem>
      </Accordion>
      <div className={styles.actions}><Button type="submit" size="sm" loading={saving} disabled={disabled || !dirty || !valid}>{t('save')}</Button></div>
    </form>
  </SettingsGroup>
}
