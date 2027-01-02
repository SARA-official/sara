'use client'

import { useId, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Guest, GuestEmployee, GuestKey, GuestUpdateInput } from '@sara/contracts'

import {
  AlertDialog, AlertDialogContent, Badge, Button, Dialog, DialogContent, EmptyState, Field, Input, Skeleton, Switch,
} from '@/design-system'
import { guestsApi } from '@/lib/api/guests'
import { toast } from '@/lib/toast'
import { InlineRow, SegmentedControl, SettingsGroup } from './shared/SettingsControls'
import { SettingsGroupSkeleton } from './shared/SettingsPageFrame'
import styles from './GuestSettings.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const QUERY_KEY = ['settings', 'guests'] as const

function useMoment() {
  const locale = useLocale()
  return (value: string) => formatDisplayStamp(locale, value, undefined, { style: STAMP.short, plain: true })
}

/**
 * Gäste: one click gives an employee with an external program an account of his own. He works with
 * the data of the user who clicked, under his own name. Core lets only that user change it.
 */
export function GuestSettings() {
  const t = useTranslations('settings.guests')
  const client = useQueryClient()
  const [shownKey, setShownKey] = useState<GuestKey & Pick<GuestEmployee, 'name' | 'file'> | null>(null)
  const guests = useQuery({ queryKey: QUERY_KEY, queryFn: guestsApi.list, staleTime: 0, retry: false })
  const refresh = () => client.invalidateQueries({ queryKey: QUERY_KEY })
  const change = useMutation({
    mutationFn: (work: () => Promise<unknown>) => work(),
    onSuccess: () => { void refresh() },
    onError: () => { toast.error({ title: t('failed') }); void refresh() },
  })
  const withKey = ({ name, file }: GuestEmployee, work: () => Promise<GuestKey>) =>
    change.mutate(async () => { setShownKey({ ...await work(), name, file }) })

  // Members without the right to administer get no answer, and nothing to look at.
  if (guests.isError || guests.data?.items.length === 0) return null
  return (
    <>
      <SettingsGroup wrapDescription title={t('title')} description={t('description')}>
        {guests.isPending ? <SettingsGroupSkeleton /> : guests.data.items.map((employee) => (
          <GuestRow
            key={employee.agent_id}
            employee={employee}
            busy={change.isPending}
            onSwitch={(on) => employee.guest
              ? change.mutate(async () => {
                const guest = await guestsApi.update(employee.guest!.id, { active: on })
                if (on && guest.key_on_server) setShownKey({ guest, key: null, name: employee.name, file: employee.file })
              })
              : withKey(employee, () => guestsApi.create(employee.agent_id))}
            onChange={(update) => change.mutate(() => guestsApi.update(employee.guest!.id, update))}
            onNewKey={() => withKey(employee, () => guestsApi.renewKey(employee.guest!.id))}
            onRevokeKey={() => change.mutate(() => guestsApi.revokeKey(employee.guest!.id))}
          />
        ))}
      </SettingsGroup>
      {shownKey ? <KeyDialog name={shownKey.name} file={shownKey.file} value={shownKey.key} outside={shownKey.guest.external_login} onClose={() => setShownKey(null)} /> : null}
    </>
  )
}

function GuestRow({ employee, busy, onSwitch, onChange, onNewKey, onRevokeKey }: {
  employee: GuestEmployee
  busy: boolean
  onSwitch: (on: boolean) => void
  onChange: (update: GuestUpdateInput) => void
  onNewKey: () => void
  onRevokeKey: () => void
}) {
  const t = useTranslations('settings.guests')
  const moment = useMoment()
  const id = useId()
  const [open, setOpen] = useState(false)
  const { guest, mine, name, file } = employee
  const last = guest?.last_sign_in
  const status = !guest ? t('status.none') : !guest.active ? t('status.off')
    : last ? t(`status.${last.origin}`, { time: moment(last.at), address: last.address ?? '' }) : t('status.never')
  return (
    <div>
      <InlineRow label={name} hint={status} wide={false}>
        {guest?.active ? (
          <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
            {open ? t('less') : t('more')}
          </Button>
        ) : null}
        <Switch
          aria-label={t('switch', { name })}
          checked={guest?.active === true}
          disabled={!mine || busy}
          onCheckedChange={onSwitch}
        />
      </InlineRow>
      {guest?.active && open ? (
        <GuestDetails id={id} guest={guest} name={name} file={file} disabled={!mine || busy} onChange={onChange} onNewKey={onNewKey} onRevokeKey={onRevokeKey} />
      ) : null}
    </div>
  )
}

function GuestDetails({ id, guest, name, file, disabled, onChange, onNewKey, onRevokeKey }: {
  id: string
  guest: Guest
  name: string
  file: string
  disabled: boolean
  onChange: (update: GuestUpdateInput) => void
  onNewKey: () => void
  onRevokeKey: () => void
}) {
  const t = useTranslations('settings.guests')
  const moment = useMoment()
  const [asking, setAsking] = useState<'renew' | 'revoke' | null>(null)
  const [reading, setReading] = useState(false)
  const choice = (field: 'sees' | 'send_mail' | 'decide', value: string, values: readonly string[], pick: (value: string) => GuestUpdateInput) => (
    <Setting label={t(`${field}.label`)} hint={t(`${field}.hint`)}>
      <SegmentedControl
        label={t(`${field}.label`)}
        value={value}
        options={values.map((option) => ({ value: option, label: t(`${field}.${option}`) }))}
        onChange={(next) => onChange(pick(next))}
        disabled={disabled}
      />
    </Setting>
  )
  return (
    <div id={id} className={styles.details}>
      {choice('sees', guest.sees, ['main_user', 'shared'], (value) => ({ sees: value as Guest['sees'] }))}
      {choice('send_mail', guest.send_mail, ['never', 'own_addresses', 'all'], (value) => ({ send_mail: value as Guest['send_mail'] }))}
      {choice('decide', guest.decide ? 'yes' : 'no', ['no', 'yes'], (value) => ({ decide: value === 'yes' }))}
      <div className={styles.switchSetting}>
        <div className={styles.grow}>
          <span className={styles.label}>{t('external.label')}</span>
          <span className={styles.hint}>{t('external.hint')}</span>
        </div>
        <Switch
          aria-label={t('external.label')}
          checked={guest.external_login}
          disabled={disabled}
          onCheckedChange={(on) => onChange({ external_login: on })}
        />
      </div>
      <Setting label={t('key.label')} hint={guest.key_created_at ? t('key.since', { time: moment(guest.key_created_at) }) : t('key.none')}>
        <div className={styles.actions}>
          <Button size="sm" variant="neutral" disabled={disabled} onClick={() => guest.key_created_at ? setAsking('renew') : onNewKey()}>{t('key.renew')}</Button>
          {guest.key_created_at ? (
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setAsking('revoke')}>{t('key.revoke')}</Button>
          ) : null}
        </div>
        {guest.key_on_server ? <KeyStored /> : null}
        {guest.key_created_at && (guest.external_login || !guest.key_on_server) ? <KeyPlace name={name} file={file} outside={guest.external_login} /> : null}
      </Setting>
      <div><Button size="sm" variant="neutral" onClick={() => setReading(true)}>{t('content.open', { name })}</Button></div>
      <AlertDialog open={asking !== null} onOpenChange={(open) => { if (!open) setAsking(null) }}>
        {asking ? (
          <AlertDialogContent
            title={t(`key.${asking}Title`, { name })}
            verb={t(`key.${asking}`)}
            target={name}
            consequence={t('key.consequence', { name })}
            cancelLabel={t('cancel')}
            confirmLabel={t(`key.${asking}`)}
            onConfirm={asking === 'renew' ? onNewKey : onRevokeKey}
          />
        ) : null}
      </AlertDialog>
      {reading ? <ContentDialog id={guest.id} name={name} onClose={() => setReading(false)} /> : null}
    </div>
  )
}

function Setting({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return (
    <div className={styles.setting}>
      <div>
        <span className={styles.label}>{label}</span>
        <span className={styles.hint}>{hint}</span>
      </div>
      {children}
    </div>
  )
}

function useCopy() {
  const t = useTranslations('settings.guests')
  return async (value: string, done: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast.confirmation({ title: done })
    } catch {
      toast.error({ title: t('key.copyFailed') })
    }
  }
}

/** SARA has put the key on its own server; there is nothing to copy. */
function KeyStored() {
  const t = useTranslations('settings.guests.stored')
  return (
    <div className={styles.keyInfo} role="status">
      <Badge tone="success">{t('title')}</Badge>
      <p className={styles.hint}>{t('hint')}</p>
    </div>
  )
}

/** Where the key goes. The command asks for it, so the key never stands in a command itself. */
function KeyPlace({ name, file, outside }: { name: string; file: string; outside: boolean }) {
  const t = useTranslations('settings.guests.place')
  const copy = useCopy()
  const command = `sara-auftrag setup ${file}${outside ? ` ${window.location.origin}` : ''}`
  return (
    <div className={styles.keyInfo}>
      <p>{t(outside ? 'outside' : 'server', { name })}</p>
      <code className={styles.command}>{command}</code>
      <Button size="sm" variant="neutral" onClick={() => { void copy(command, t('copied')) }}>{t('copy')}</Button>
      <p className={styles.hint}>{t('asks', { file: `~/.sara/guests/${file}.env` })}</p>
    </div>
  )
}

/** The only moment the key can be read; without one it lies on the server already. */
function KeyDialog({ name, file, value, outside, onClose }: { name: string; file: string; value: string | null; outside: boolean; onClose: () => void }) {
  const t = useTranslations('settings.guests')
  const copy = useCopy()
  if (value === null) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
        <DialogContent title={t('stored.title')} description={t('stored.ready', { name })} closeLabel={t('close')}>
          <div className={styles.dialogEnd}><Button onClick={onClose}>{t('stored.done')}</Button></div>
        </DialogContent>
      </Dialog>
    )
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent title={t('key.showTitle', { name })} description={t('key.showOnce')} closeLabel={t('close')}>
        <div className={styles.dialogBody}>
          <Field label={t('key.label')}>
            <Input readOnly value={value} onFocus={(event) => event.currentTarget.select()} />
          </Field>
          <Button onClick={() => { void copy(value, t('key.copied')) }}>{t('key.copy')}</Button>
          <KeyPlace name={name} file={file} outside={outside} />
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ContentDialog({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const t = useTranslations('settings.guests')
  const moment = useMoment()
  const content = useInfiniteQuery({
    queryKey: [...QUERY_KEY, id, 'content'],
    queryFn: ({ pageParam }) => guestsApi.content(id, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor,
  })
  const items = content.data?.pages.flatMap((page) => page.items) ?? []
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent width="wide" title={t('content.title', { name })} description={t('content.description')} closeLabel={t('close')}>
        {content.isPending ? <Skeleton size="lg" /> : content.isError ? <p role="alert">{t('content.failed')}</p>
          : items.length === 0 ? <EmptyState state="empty" title={t('content.empty')} description={t('content.emptyHint')} /> : (
            <ul className={styles.contentList}>
              {items.map((item) => (
                <li key={`${item.kind}-${item.id}`}>
                  <span className={styles.hint}>{t(`content.${item.kind}`)} · {moment(item.at)}</span>
                  {item.title ? <span className={styles.label}>{item.title}</span> : null}
                  {item.text ? <p className={styles.contentText}>{item.text}</p> : null}
                </li>
              ))}
            </ul>
          )}
        {content.hasNextPage ? (
          <Button variant="neutral" loading={content.isFetchingNextPage} onClick={() => { void content.fetchNextPage() }}>{t('content.older')}</Button>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
