'use client'

import { useState, type FormEvent } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetFooter,
} from '@/design-system'
import {
  type AddressBody,
  type ChannelAddBody,
  type ChannelUpdateBody,
  type ContactAddressRow,
  type ContactChannelRow,
} from '@/lib/api/contacts-channels'
import { addressBody, addressChanged, labelValue, type ChannelFailure } from './channel-editing'
import local from './data.module.css'

/**
 * The forms of the Reachable card: one sheet for a channel, one for a postal address, one
 * confirmation for ending a value or removing one that was a mistake. Each collects what the
 * user typed, sends it to Core with the contact version it was read at, and stays open with
 * Core's own reason when Core refuses.
 */

export type ChannelType = 'email' | 'phone' | 'url'
export type ChannelFormChannelRow = Pick<
  ContactChannelRow,
  'id' | 'type' | 'value_raw' | 'label' | 'primary' | 'verified'
>
export type ChannelFormAddressRow = Pick<
  ContactAddressRow,
  | 'id'
  | 'value_raw'
  | 'line_1'
  | 'line_2'
  | 'postal_code'
  | 'locality'
  | 'region'
  | 'country_code'
  | 'label'
  | 'primary'
>
export type ChannelForm =
  | { kind: 'channel-add'; type: ChannelType }
  | { kind: 'channel-edit'; row: ChannelFormChannelRow; makePrimary?: boolean }
  | { kind: 'address-add' }
  | { kind: 'address-edit'; row: ChannelFormAddressRow; makePrimary?: boolean }
export type ChannelConfirm = {
  action: 'end' | 'undo'
  target: 'channel' | 'address'
  id: string
  value: string
  primary: boolean
}

/** Storage owner injected into the shared Contact channel/address sheets. */
export interface ChannelFormsOwnerAdapter {
  recordId: string
  defaultCountryCode?: string
  refresh: () => Promise<void>
  describeFailure: (error: unknown) => ChannelFailure
  addChannel: (body: ChannelAddBody) => Promise<unknown>
  updateChannel: (id: string, body: ChannelUpdateBody) => Promise<unknown>
  endChannel: (id: string, version: number) => Promise<unknown>
  undoChannel: (id: string, version: number) => Promise<unknown>
  addAddress: (body: AddressBody) => Promise<unknown>
  updateAddress: (id: string, body: AddressBody) => Promise<unknown>
  endAddress: (id: string, version: number) => Promise<unknown>
  undoAddress: (id: string, version: number) => Promise<unknown>
}

const COPY = 'crm.contactsV2.detail3.data'

/**
 * One write at a time. Nothing is patched in place: after a write every read of this contact is
 * invalidated and the page rereads Core. A refusal keeps the form and its draft open and says
 * what Core answered, with "Reload" where the stored state has moved on.
 */
function useChannelWrite(owner: ChannelFormsOwnerAdapter, onDone: () => void) {
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<ChannelFailure | null>(null)
  async function submit(write: () => Promise<unknown>) {
    setPending(true)
    setFailure(null)
    try {
      await write()
    } catch (error) {
      setFailure(owner.describeFailure(error))
      setPending(false)
      return
    }
    await owner.refresh().catch(() => undefined)
    setPending(false)
    onDone()
  }
  async function reload() {
    setPending(true)
    await owner.refresh().catch(() => undefined)
    setPending(false)
    setFailure({ key: 'reloaded', reload: false, contactId: null, canConfirm: false })
  }
  return { pending, failure, submit, reload }
}

function FailureNote({
  failure,
  pending,
  onReload,
  onConfirm,
}: {
  failure: ChannelFailure | null
  pending: boolean
  onReload: () => void
  onConfirm?: () => void
}) {
  const t = useTranslations(COPY)
  if (!failure) return null
  return (
    <Alert tone="danger" className={local.formFailure}>
      <p>
        {t(`channels.errors.${failure.key}`)}{' '}
        {failure.contactId ? (
          <Link href={`/contacts/${encodeURIComponent(failure.contactId)}`} className={local.link}>
            {t('channels.errors.openContact')}
          </Link>
        ) : null}
      </p>
      {failure.reload ? (
        <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={onReload}>
          {t('channels.reload')}
        </Button>
      ) : null}
      {failure.canConfirm && onConfirm ? (
        <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={onConfirm}>
          {t('channels.confirmDeleted')}
        </Button>
      ) : null}
    </Alert>
  )
}

function Check({
  id,
  checked,
  disabled,
  onChange,
  label,
  hint,
}: {
  id: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
  label: string
  hint?: string
}) {
  return (
    <div className={local.check}>
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onChange(value === true)}
      />
      <Label htmlFor={id}>{label}</Label>
      {hint ? <p className={local.formNote}>{hint}</p> : null}
    </div>
  )
}

// ── Forms ─────────────────────────────────────────────────────────────────────────────────────

export function ChannelSheet({
  owner,
  form,
  version,
  hasPrimary,
  onClose,
  onChanged,
}: {
  owner: ChannelFormsOwnerAdapter
  form: Extract<ChannelForm, { kind: 'channel-add' | 'channel-edit' }>
  version: number
  hasPrimary: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const t = useTranslations(COPY)
  const editing = form.kind === 'channel-edit'
  const row = editing ? form.row : null
  const type = editing ? form.row.type : form.type
  const [value, setValue] = useState('')
  const [label, setLabel] = useState(row?.label ?? '')
  const [primary, setPrimary] = useState(
    editing ? Boolean(row?.primary) || form.makePrimary === true : !hasPrimary
  )
  const [verified, setVerified] = useState<'unknown' | 'yes' | 'no'>(
    row?.verified === true ? 'yes' : row?.verified === false ? 'no' : 'unknown'
  )
  const { pending, failure, submit, reload } = useChannelWrite(owner, () => {
    onChanged()
    onClose()
  })
  const verifiedValue = verified === 'yes' ? true : verified === 'no' ? false : null
  const changed =
    !editing ||
    labelValue(label) !== (row?.label ?? null) ||
    verifiedValue !== (row?.verified ?? null) ||
    (primary && !row?.primary)
  const canSave = (editing || value.trim().length > 0) && changed

  function save(confirmDeleted = false) {
    if (!canSave) return
    if (editing && row)
      return void submit(() =>
        owner.updateChannel(row.id, {
          ...(labelValue(label) !== (row.label ?? null) ? { label: labelValue(label) } : {}),
          ...(verifiedValue !== (row.verified ?? null) ? { verified: verifiedValue } : {}),
          ...(primary && !row.primary ? { primary: true as const } : {}),
          expected_version: version,
        })
      )
    return void submit(() =>
      owner.addChannel({
        type,
        value_raw: value.trim(),
        label: labelValue(label),
        primary,
        ...(verifiedValue === null ? {} : { verified: verifiedValue }),
        ...(confirmDeleted ? { confirm_deleted_address: true } : {}),
        expected_version: version,
      })
    )
  }

  return (
    <Sheet open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <SheetContent
        title={editing ? t('channels.form.editTitle') : t(`channels.form.addTitle.${type}`)}
        closeLabel={t('channels.form.close')}
        size="sm"
      >
        <form
          className={local.form}
          noValidate
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            if (!pending) save()
          }}
        >
          {editing && row ? (
            <p className={local.formNote}>{row.value_raw}</p>
          ) : (
            <Field
              label={t(`channels.form.value.${type}`)}
              description={t(`channels.form.hint.${type}`)}
            >
              <Input
                value={value}
                autoFocus
                inputMode={type === 'phone' ? 'tel' : type === 'email' ? 'email' : 'url'}
                onChange={(event) => setValue(event.target.value)}
              />
            </Field>
          )}
          <Field label={t('channels.form.label')} description={t('channels.form.labelHint')}>
            <Input value={label} onChange={(event) => setLabel(event.target.value)} />
          </Field>
          <Check
            id="channel-primary"
            checked={primary}
            disabled={editing && Boolean(row?.primary)}
            onChange={setPrimary}
            label={t(`channels.form.primary.${type}`)}
            hint={
              editing && row?.primary
                ? t('channels.form.primaryAlready')
                : t('channels.form.primaryHint')
            }
          />
          <Select
            value={verified}
            onValueChange={(value) => setVerified(value as 'unknown' | 'yes' | 'no')}
          >
            <Field
              className={local.fieldFill}
              label={t('channels.form.verified')}
              description={t('channels.form.verifiedHint')}
            >
              <SelectTrigger size="sm" fill>
                <SelectValue />
              </SelectTrigger>
            </Field>
            <SelectContent>
              <SelectItem value="unknown">{t('channels.form.verifiedUnknown')}</SelectItem>
              <SelectItem value="yes">{t('channels.form.verifiedYes')}</SelectItem>
              <SelectItem value="no">{t('channels.form.verifiedNo')}</SelectItem>
            </SelectContent>
          </Select>
          <FailureNote
            failure={failure}
            pending={pending}
            onReload={() => void reload()}
            onConfirm={() => save(true)}
          />
          <SheetFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              {t('channels.form.cancel')}
            </Button>
            <Button type="submit" disabled={pending || !canSave} loading={pending}>
              {pending ? t('channels.form.saving') : t('channels.form.save')}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  )
}

export function AddressSheet({
  owner,
  form,
  version,
  hasPrimary,
  onClose,
  onChanged,
}: {
  owner: ChannelFormsOwnerAdapter
  form: Extract<ChannelForm, { kind: 'address-add' | 'address-edit' }>
  version: number
  hasPrimary: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const t = useTranslations(COPY)
  const row = form.kind === 'address-edit' ? form.row : null
  const [fields, setFields] = useState({
    line_1: row?.line_1 ?? '',
    line_2: row?.line_2 ?? '',
    postal_code: row?.postal_code ?? '',
    locality: row?.locality ?? '',
    region: row?.region ?? '',
    country_code: row?.country_code ?? owner.defaultCountryCode ?? '',
    label: row?.label ?? '',
  })
  const [primary, setPrimary] = useState(
    row ? row.primary || (form.kind === 'address-edit' && form.makePrimary === true) : !hasPrimary
  )
  const { pending, failure, submit, reload } = useChannelWrite(owner, () => {
    onChanged()
    onClose()
  })
  const body = addressBody(fields)
  const changed = row ? addressChanged(row, body) || (primary && !row.primary) : true
  const canSave = Boolean(body.line_1 || body.locality) && changed
  const set = (key: keyof typeof fields) => (event: { target: { value: string } }) =>
    setFields((current) => ({ ...current, [key]: event.target.value }))

  function save() {
    if (!canSave) return
    if (row)
      return void submit(() =>
        owner.updateAddress(row.id, {
          ...body,
          ...(primary && !row.primary ? { primary: true } : {}),
          expected_version: version,
        })
      )
    return void submit(() => owner.addAddress({ ...body, primary, expected_version: version }))
  }

  return (
    <Sheet open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <SheetContent
        title={row ? t('channels.address.editTitle') : t('channels.address.addTitle')}
        closeLabel={t('channels.form.close')}
        size="sm"
      >
        <form
          className={local.form}
          noValidate
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            if (!pending) save()
          }}
        >
          <Field label={t('channels.address.line1')}>
            <Input value={fields.line_1} autoFocus onChange={set('line_1')} />
          </Field>
          <Field label={t('channels.address.line2')}>
            <Input value={fields.line_2} onChange={set('line_2')} />
          </Field>
          <div className={local.formRow}>
            <Field label={t('channels.address.postalCode')}>
              <Input value={fields.postal_code} onChange={set('postal_code')} />
            </Field>
            <Field label={t('channels.address.locality')}>
              <Input value={fields.locality} onChange={set('locality')} />
            </Field>
          </div>
          <div className={local.formRow}>
            <Field label={t('channels.address.region')}>
              <Input value={fields.region} onChange={set('region')} />
            </Field>
            <Field label={t('channels.address.country')}>
              <Input value={fields.country_code} onChange={set('country_code')} />
            </Field>
          </div>
          <Field label={t('channels.form.label')} description={t('channels.address.labelHint')}>
            <Input value={fields.label} onChange={set('label')} />
          </Field>
          <Check
            id="address-primary"
            checked={primary}
            disabled={Boolean(row?.primary)}
            onChange={setPrimary}
            label={t('channels.address.primary')}
            hint={row?.primary ? t('channels.form.primaryAlready') : t('channels.form.primaryHint')}
          />
          {row ? <p className={local.formNote}>{t('channels.address.correctionNote')}</p> : null}
          <FailureNote failure={failure} pending={pending} onReload={() => void reload()} />
          <SheetFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              {t('channels.form.cancel')}
            </Button>
            <Button type="submit" disabled={pending || !canSave} loading={pending}>
              {pending ? t('channels.form.saving') : t('channels.form.save')}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  )
}

export function ConfirmDialog({
  owner,
  confirm,
  version,
  onClose,
  onChanged,
}: {
  owner: ChannelFormsOwnerAdapter
  confirm: ChannelConfirm
  version: number
  onClose: () => void
  onChanged: () => void
}) {
  const t = useTranslations(COPY)
  const { pending, failure, submit, reload } = useChannelWrite(owner, () => {
    onChanged()
    onClose()
  })
  const write = () => {
    if (confirm.action === 'end')
      return confirm.target === 'channel'
        ? owner.endChannel(confirm.id, version)
        : owner.endAddress(confirm.id, version)
    return confirm.target === 'channel'
      ? owner.undoChannel(confirm.id, version)
      : owner.undoAddress(confirm.id, version)
  }
  return (
    <Dialog open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <DialogContent
        title={t(`channels.${confirm.action}.title`, { value: confirm.value })}
        description={t(`channels.${confirm.action}.body`)}
        closeLabel={t('channels.form.close')}
      >
        {confirm.action === 'end' && confirm.primary ? (
          <p className={local.formNote}>{t('channels.end.primaryNote')}</p>
        ) : null}
        <FailureNote failure={failure} pending={pending} onReload={() => void reload()} />
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
            {t('channels.form.cancel')}
          </Button>
          <Button
            type="button"
            variant={confirm.action === 'undo' ? 'danger' : 'primary'}
            disabled={pending}
            loading={pending}
            onClick={() => void submit(write)}
          >
            {t(`channels.${confirm.action}.confirm`)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
