'use client'

import { useState, type FormEvent, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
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
  Textarea,
} from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  assignContactCompany,
  assignContactHat,
  deleteContactRelation,
  editContactCompanyLink,
  editContactHat,
  editContactInitiativeParticipation,
  editContactRelation,
  endContactCompanyLink,
  recordContactRelation,
  removeContactCompanyLink,
  removeContactHat,
  removeContactInitiativeParticipation,
  removeContactProject,
  type ContactRelationshipItem,
} from '@/lib/api/contacts-relations'
import { invalidateContactRelationships } from '@/lib/queries/contacts-relations'
import {
  CONTACT_RELATION_CHOICES,
  changedFields,
  describeWriteFailure,
  edgeOf,
  localToday,
  parseStrength,
  contactChoiceOf,
  strengthText,
  textValue,
  type WriteFailure,
} from './relationshipEditing'
import { RelationTargetPicker, type PickedTarget } from './RelationTargetPicker'
import local from './relationships.module.css'

const COPY = 'crm.contactsV2.detail3.relationships'

/**
 * One write in flight at a time. After success the relationship reads and the contact reads are
 * invalidated (nothing optimistic) and the form closes; a failure keeps the form and its draft
 * open and says what happened, with "Reload" when the stored state differs from the form.
 */
function useRelationSubmit(read: ContactsV2DetailRead, contactId: string, onDone: () => void) {
  const client = useQueryClient()
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  async function submit(write: () => Promise<unknown>, affected: readonly string[] = []) {
    setPending(true)
    setFailure(null)
    try {
      await write()
    } catch (error) {
      setFailure(describeWriteFailure(error))
      setPending(false)
      return
    }
    await invalidateContactRelationships(client, read, [contactId, ...affected]).catch(
      () => undefined
    )
    setPending(false)
    onDone()
  }
  async function reload() {
    setPending(true)
    await invalidateContactRelationships(client, read, [contactId]).catch(() => undefined)
    setPending(false)
    setFailure({ key: 'reloaded', reload: false })
  }
  return { pending, failure, submit, reload }
}

function FailureNote({
  failure,
  pending,
  onReload,
}: {
  failure: WriteFailure | null
  pending: boolean
  onReload: () => void
}) {
  const t = useTranslations(COPY)
  if (!failure) return null
  return (
    <Alert tone="danger" className={local.formFailure}>
      <p>{t(`errors.${failure.key}`)}</p>
      {failure.reload ? (
        <Button type="button" size="sm" variant="secondary" disabled={pending} onClick={onReload}>
          {t('edit.reload')}
        </Button>
      ) : null}
    </Alert>
  )
}

/** The entry being edited was removed or moved out of the loaded rows since the form opened. */
function GoneNote({ gone }: { gone: boolean }) {
  const t = useTranslations(COPY)
  return gone ? <Alert tone="danger">{t('errors.gone')}</Alert> : null
}

interface SheetFrameProps {
  title: string
  description?: string
  pending: boolean
  canSave: boolean
  onClose: () => void
  onSubmit: () => void
  saveLabel: string
  children: ReactNode
}

function SheetFrame({
  title,
  description,
  pending,
  canSave,
  onClose,
  onSubmit,
  saveLabel,
  children,
}: SheetFrameProps) {
  const t = useTranslations(COPY)
  return (
    <Sheet open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <SheetContent title={title} description={description} closeLabel={t('edit.close')} size="sm">
        <form
          className={local.form}
          noValidate
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            if (!pending) onSubmit()
          }}
        >
          {children}
          <SheetFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              {t('edit.cancel')}
            </Button>
            <Button type="submit" disabled={pending || !canSave} loading={pending}>
              {pending ? t('edit.saving') : saveLabel}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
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
  hint?: string | null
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

function Target({ label, name }: { label: string; name: string }) {
  return (
    <div className={local.target}>
      <span className={local.targetLabel}>{label}</span>
      <span className={local.targetName}>{name}</span>
    </div>
  )
}

interface FormProps {
  read: ContactsV2DetailRead
  contactId: string
  /** The entry as the form opened with it; null when adding. */
  opened: ContactRelationshipItem | null
  /** The same entry in the latest read (its version moves on after a reload); null if gone. */
  current: ContactRelationshipItem | null
  onClose: () => void
}

// ── Employment ────────────────────────────────────────────────────────────────────────────────

export function CompanyLinkSheet({ read, contactId, opened, current, onClose }: FormProps) {
  const t = useTranslations(COPY)
  const editing = opened !== null
  const ended = opened?.is_current === false
  const [initial] = useState(() => ({
    role: opened?.role ?? '',
    department: opened?.employment?.department ?? '',
    email: opened?.employment?.email ?? '',
    phone: opened?.employment?.phone ?? '',
    started_at: opened?.employment?.started_on ?? '',
    ended_at: opened?.employment?.ended_on ?? '',
    is_primary: Boolean(opened?.is_primary),
  }))
  const [form, setForm] = useState(initial)
  const [company, setCompany] = useState<PickedTarget | null>(null)
  const [tried, setTried] = useState(false)
  const { pending, failure, submit, reload } = useRelationSubmit(read, contactId, onClose)
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) =>
    setForm((draft) => ({ ...draft, [key]: value }))

  const values = (draft: typeof form) => ({
    role: textValue(draft.role),
    department: textValue(draft.department),
    email: textValue(draft.email),
    phone: textValue(draft.phone),
    started_at: draft.started_at || null,
    ...(ended ? { ended_at: draft.ended_at || null } : {}),
    is_primary: draft.is_primary,
  })
  const changes = changedFields(values(initial), values(form))
  const periodInvalid = Boolean(
    form.started_at && ended && form.ended_at && form.started_at > form.ended_at
  )
  const gone = editing && current === null
  const canSave = editing ? Object.keys(changes).length > 0 && !gone : true

  function save() {
    setTried(true)
    if (periodInvalid) return
    if (!editing) {
      if (!company) return
      void submit(() =>
        assignContactCompany(contactId, { company_id: company.id, ...values(form) })
      )
      return
    }
    void submit(() =>
      editContactCompanyLink(contactId, opened.relation_id, {
        ...changes,
        ...(current?.version ? { expected_version: current.version } : {}),
      })
    )
  }

  return (
    <SheetFrame
      title={
        editing
          ? t('edit.company.editTitle', { name: opened.target_name })
          : t('edit.company.addTitle')
      }
      description={
        editing ? (ended ? t('edit.company.endedNote') : undefined) : t('edit.company.addNote')
      }
      pending={pending}
      canSave={canSave}
      onClose={onClose}
      onSubmit={save}
      saveLabel={editing ? t('edit.save') : t('edit.company.add')}
    >
      {editing ? (
        <Target label={t('edit.company.company')} name={opened.target_name} />
      ) : (
        <Field
          label={t('edit.company.company')}
          required
          requiredText={t('edit.required')}
          error={tried && !company ? t('edit.company.pick') : undefined}
        >
          <RelationTargetPicker
            kind="company"
            contactId={contactId}
            value={company}
            onChange={setCompany}
            label={t('edit.company.company')}
            invalid={tried && !company}
          />
        </Field>
      )}
      <Field label={t('edit.company.role')}>
        <Input size="sm" value={form.role} onChange={(event) => set('role', event.target.value)} />
      </Field>
      <Field label={t('edit.company.department')}>
        <Input
          size="sm"
          value={form.department}
          onChange={(event) => set('department', event.target.value)}
        />
      </Field>
      <div className={local.formRow}>
        <Field label={t('edit.company.email')}>
          <Input
            size="sm"
            type="email"
            value={form.email}
            onChange={(event) => set('email', event.target.value)}
          />
        </Field>
        <Field label={t('edit.company.phone')}>
          <Input
            size="sm"
            type="tel"
            value={form.phone}
            onChange={(event) => set('phone', event.target.value)}
          />
        </Field>
      </div>
      <p className={local.formNote}>{t('edit.company.channelNote')}</p>
      <div className={local.formRow}>
        <Field label={t('edit.company.startedAt')}>
          <Input
            size="sm"
            type="date"
            value={form.started_at}
            onChange={(event) => set('started_at', event.target.value)}
          />
        </Field>
        {ended ? (
          <Field
            label={t('edit.company.endedAt')}
            error={periodInvalid ? t('errors.invalid_period') : undefined}
          >
            <Input
              size="sm"
              type="date"
              value={form.ended_at}
              onChange={(event) => set('ended_at', event.target.value)}
            />
          </Field>
        ) : null}
      </div>
      <Check
        id="relation-company-primary"
        checked={form.is_primary}
        disabled={ended}
        onChange={(value) => set('is_primary', value)}
        label={t('edit.company.primary')}
        hint={ended ? t('edit.company.primaryEnded') : t('edit.company.primaryNote')}
      />
      <GoneNote gone={gone} />
      <FailureNote failure={failure} pending={pending} onReload={() => void reload()} />
    </SheetFrame>
  )
}

// ── Hats ──────────────────────────────────────────────────────────────────────────────────────

export function HatLinkSheet({ read, contactId, opened, current, onClose }: FormProps) {
  const t = useTranslations(COPY)
  const editing = opened !== null
  const inactive = opened?.is_current === false
  const [initial] = useState(() => ({
    role_in_context: opened?.role ?? '',
    is_primary: Boolean(opened?.is_primary),
  }))
  const [form, setForm] = useState(initial)
  const [hat, setHat] = useState<PickedTarget | null>(null)
  const [tried, setTried] = useState(false)
  const { pending, failure, submit, reload } = useRelationSubmit(read, contactId, onClose)
  const values = (draft: typeof form) => ({
    role_in_context: textValue(draft.role_in_context),
    is_primary: draft.is_primary,
  })
  const changes = changedFields(values(initial), values(form))
  const gone = editing && current === null
  const canSave = editing ? Object.keys(changes).length > 0 && !gone : true

  function save() {
    setTried(true)
    if (!editing) {
      if (!hat) return
      void submit(() => assignContactHat(contactId, { hat_id: hat.id, ...values(form) }))
      return
    }
    void submit(() => editContactHat(contactId, opened.target_ref.id, changes))
  }

  return (
    <SheetFrame
      title={
        editing ? t('edit.hat.editTitle', { name: opened.target_name }) : t('edit.hat.addTitle')
      }
      description={t('edit.hat.note')}
      pending={pending}
      canSave={canSave}
      onClose={onClose}
      onSubmit={save}
      saveLabel={editing ? t('edit.save') : t('edit.hat.add')}
    >
      {editing ? (
        <Target label={t('edit.hat.hat')} name={opened.target_name} />
      ) : (
        <Field
          label={t('edit.hat.hat')}
          required
          requiredText={t('edit.required')}
          error={tried && !hat ? t('edit.hat.pick') : undefined}
        >
          <RelationTargetPicker
            kind="hat"
            contactId={contactId}
            value={hat}
            onChange={setHat}
            label={t('edit.hat.hat')}
            invalid={tried && !hat}
          />
        </Field>
      )}
      <Field label={t('edit.hat.roleInContext')} description={t('edit.hat.roleNote')}>
        <Input
          size="sm"
          value={form.role_in_context}
          onChange={(event) =>
            setForm((draft) => ({ ...draft, role_in_context: event.target.value }))
          }
        />
      </Field>
      <Check
        id="relation-hat-primary"
        checked={form.is_primary}
        disabled={inactive}
        onChange={(value) => setForm((draft) => ({ ...draft, is_primary: value }))}
        label={t('edit.hat.primary')}
        hint={inactive ? t('errors.inactive_primary') : t('edit.hat.primaryNote')}
      />
      <GoneNote gone={gone} />
      <FailureNote failure={failure} pending={pending} onReload={() => void reload()} />
    </SheetFrame>
  )
}

// ── Initiative participation (C060) ───────────────────────────────────────────────────────────

/**
 * This contact's participation in one initiative. The write goes to the initiative's own
 * contact-scoped intent, which touches exactly this participation row — the other stakeholders of
 * that initiative are neither read nor rewritten, so none of them can be lost.
 */
export function InitiativeParticipationSheet({
  read,
  contactId,
  opened,
  current,
  onClose,
}: FormProps) {
  const t = useTranslations(COPY)
  const editing = opened !== null
  const [initial] = useState(() => ({
    role: opened?.role ?? '',
    influence:
      opened?.influence === null || opened?.influence === undefined ? '' : String(opened.influence),
    note: opened?.notes ?? '',
  }))
  const [form, setForm] = useState(initial)
  const [initiative, setInitiative] = useState<PickedTarget | null>(null)
  const [tried, setTried] = useState(false)
  const { pending, failure, submit, reload } = useRelationSubmit(read, contactId, onClose)
  const influenceValid = form.influence === '' || /^[1-5]$/.test(form.influence.trim())
  const values = (draft: typeof form) => ({
    role: textValue(draft.role),
    influence: draft.influence.trim() ? Number(draft.influence.trim()) : null,
    note: textValue(draft.note),
  })
  const changes = changedFields(values(initial), values(form))
  const gone = editing && current === null
  const canSave = (editing ? Object.keys(changes).length > 0 && !gone : true) && influenceValid

  function save() {
    setTried(true)
    if (!influenceValid) return
    const target = editing ? opened.target_ref.id : initiative?.id
    if (!target) return
    void submit(() => editContactInitiativeParticipation(contactId, target, values(form)))
  }

  return (
    <SheetFrame
      title={
        editing
          ? t('edit.initiative.editTitle', { name: opened.target_name })
          : t('edit.initiative.addTitle')
      }
      description={t('edit.initiative.note')}
      pending={pending}
      canSave={canSave}
      onClose={onClose}
      onSubmit={save}
      saveLabel={editing ? t('edit.save') : t('edit.initiative.add')}
    >
      {editing ? (
        <Target label={t('edit.initiative.initiative')} name={opened.target_name} />
      ) : (
        <Field
          label={t('edit.initiative.initiative')}
          required
          requiredText={t('edit.required')}
          error={tried && !initiative ? t('edit.initiative.pick') : undefined}
        >
          <RelationTargetPicker
            kind="initiative"
            contactId={contactId}
            value={initiative}
            onChange={setInitiative}
            label={t('edit.initiative.initiative')}
            invalid={tried && !initiative}
          />
        </Field>
      )}
      <Field label={t('edit.initiative.role')} description={t('edit.initiative.roleNote')}>
        <Input
          size="sm"
          value={form.role}
          onChange={(event) => setForm((draft) => ({ ...draft, role: event.target.value }))}
        />
      </Field>
      <Field
        label={t('edit.initiative.influence')}
        description={t('edit.initiative.influenceNote')}
        error={tried && !influenceValid ? t('edit.initiative.influenceInvalid') : undefined}
      >
        <Input
          size="sm"
          inputMode="numeric"
          value={form.influence}
          className={local.strength}
          onChange={(event) => setForm((draft) => ({ ...draft, influence: event.target.value }))}
          aria-invalid={tried && !influenceValid ? true : undefined}
        />
      </Field>
      <Field label={t('edit.initiative.noteField')}>
        <Textarea
          size="sm"
          rows={3}
          value={form.note}
          onChange={(event) => setForm((draft) => ({ ...draft, note: event.target.value }))}
        />
      </Field>
      <GoneNote gone={gone} />
      <FailureNote failure={failure} pending={pending} onReload={() => void reload()} />
    </SheetFrame>
  )
}

// ── Recorded contact relations ────────────────────────────────────────────────────────────────

export function ContactRelationSheet({
  read,
  contactId,
  contactName,
  opened,
  current,
  onClose,
}: FormProps & { contactName: string }) {
  const t = useTranslations(COPY)
  const roles = useTranslations('crm.contactsV2.relations2.rel.relationshipRole')
  const editing = opened !== null
  const [initialChoice] = useState(() => (opened ? contactChoiceOf(opened) : null))
  const [choice, setChoice] = useState<string | null>(initialChoice)
  const [initialNotes] = useState(() => opened?.notes ?? '')
  const [notes, setNotes] = useState(initialNotes)
  const [initialStrength] = useState(() => strengthText(opened?.weight))
  const [strength, setStrength] = useState(initialStrength)
  const [contact, setContact] = useState<PickedTarget | null>(null)
  const [tried, setTried] = useState(false)
  const { pending, failure, submit, reload } = useRelationSubmit(read, contactId, onClose)
  const other = editing ? opened.target_ref.id : contact?.id
  const otherName = editing ? opened.target_name : contact?.name
  const notesChanged = textValue(notes) !== textValue(initialNotes)
  const choiceChanged = choice !== initialChoice
  const parsedStrength = parseStrength(strength)
  const strengthChanged = strength.trim() !== initialStrength
  const gone = editing && current === null
  const canSave = editing
    ? (notesChanged || choiceChanged || strengthChanged) && Boolean(choice) && !gone
    : true

  function save() {
    setTried(true)
    if (!choice || !other || !parsedStrength.valid) return
    const weight = parsedStrength.value
    if (!editing) {
      void submit(
        () =>
          recordContactRelation({
            ...edgeOf(choice, contactId, other),
            ...(weight !== null ? { weight } : {}),
            notes: textValue(notes),
          }),
        [other]
      )
      return
    }
    void submit(
      () =>
        editContactRelation(opened.relation_id, {
          ...(choiceChanged ? edgeOf(choice, contactId, other) : {}),
          ...(strengthChanged ? { weight } : {}),
          ...(notesChanged ? { notes: textValue(notes) } : {}),
          ...(current?.version ? { expected_version: current.version } : {}),
        }),
      [other]
    )
  }

  const label = (value: string) => {
    const [type, direction] = value.split(':')
    return roles(`${type}.${direction}`)
  }

  return (
    <SheetFrame
      title={
        editing
          ? t('edit.contact.editTitle', { name: opened.target_name })
          : t('edit.contact.addTitle')
      }
      description={t('edit.contact.note')}
      pending={pending}
      canSave={canSave}
      onClose={onClose}
      onSubmit={save}
      saveLabel={editing ? t('edit.save') : t('edit.contact.add')}
    >
      {editing ? (
        <Target label={t('edit.contact.contact')} name={opened.target_name} />
      ) : (
        <Field
          label={t('edit.contact.contact')}
          required
          requiredText={t('edit.required')}
          error={tried && !contact ? t('edit.contact.pick') : undefined}
        >
          <RelationTargetPicker
            kind="person"
            contactId={contactId}
            value={contact}
            onChange={setContact}
            label={t('edit.contact.contact')}
            invalid={tried && !contact}
          />
        </Field>
      )}
      <Select value={choice ?? ''} onValueChange={setChoice}>
        <Field
          className={local.fieldFill}
          label={t('edit.contact.relation')}
          required
          requiredText={t('edit.required')}
          description={t('edit.contact.relationNote', { name: contactName })}
          error={tried && !choice ? t('edit.contact.pickRelation') : undefined}
        >
          <SelectTrigger size="sm" fill>
            <SelectValue placeholder={t('edit.contact.relationPlaceholder')} />
          </SelectTrigger>
        </Field>
        <SelectContent>
          {CONTACT_RELATION_CHOICES.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {label(option.value)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {choice && otherName ? (
        <p className={local.formNote} data-testid="relation-sentence">
          {t('edit.contact.sentence', {
            name: contactName,
            relation: label(choice),
            other: otherName,
          })}
        </p>
      ) : null}
      <Field
        label={t('edit.contact.strength')}
        description={t('edit.contact.strengthNote')}
        error={tried && !parsedStrength.valid ? t('edit.contact.strengthInvalid') : undefined}
      >
        <Input
          size="sm"
          inputMode="numeric"
          value={strength}
          onChange={(event) => setStrength(event.target.value)}
          className={local.strength}
          aria-invalid={tried && !parsedStrength.valid ? true : undefined}
        />
      </Field>
      <Field label={t('edit.contact.notes')}>
        <Textarea
          size="sm"
          rows={3}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
        />
      </Field>
      <GoneNote gone={gone} />
      <FailureNote failure={failure} pending={pending} onReload={() => void reload()} />
    </SheetFrame>
  )
}

// ── End, remove, deactivate, reactivate ───────────────────────────────────────────────────────

export type ConfirmAction = 'end' | 'remove' | 'deactivate' | 'reactivate'

export function RelationConfirmDialog({
  read,
  contactId,
  action,
  opened,
  current,
  onClose,
}: Omit<FormProps, 'opened'> & { opened: ContactRelationshipItem; action: ConfirmAction }) {
  const t = useTranslations(COPY)
  const kind = opened.source_system
  const [endedAt, setEndedAt] = useState(localToday)
  const { pending, failure, submit, reload } = useRelationSubmit(read, contactId, onClose)
  const startedOn = opened.employment?.started_on ?? null
  const endInvalid = action === 'end' && (!endedAt || Boolean(startedOn && endedAt < startedOn))
  const gone = current === null
  const key = `confirm.${kind}.${action}`

  function confirm() {
    if (endInvalid || gone) return
    const target = opened.target_ref.id
    if (kind === 'company' && action === 'end')
      return void submit(() =>
        endContactCompanyLink(contactId, opened.relation_id, {
          ended_at: endedAt,
          ...(current?.version ? { expected_version: current.version } : {}),
        })
      )
    if (kind === 'company' && action === 'remove')
      return void submit(() => removeContactCompanyLink(contactId, opened.relation_id))
    if (kind === 'hat' && (action === 'deactivate' || action === 'reactivate'))
      return void submit(() =>
        editContactHat(contactId, target, { is_active: action === 'reactivate' })
      )
    if (kind === 'hat' && action === 'remove')
      return void submit(() => removeContactHat(contactId, target))
    if (kind === 'person' && action === 'remove')
      return void submit(() => deleteContactRelation(opened.relation_id), [target])
    if (kind === 'initiative' && action === 'remove')
      return void submit(() => removeContactInitiativeParticipation(contactId, target))
    if (kind === 'project' && action === 'remove')
      return void submit(() => removeContactProject(contactId, target))
  }

  return (
    <Dialog open onOpenChange={(open) => (open || pending ? undefined : onClose())}>
      <DialogContent
        title={t(`${key}.title`, { name: opened.target_name })}
        description={t(`${key}.body`)}
        closeLabel={t('edit.close')}
      >
        {action === 'end' ? (
          <Field
            label={t('edit.company.endedAt')}
            error={
              endInvalid
                ? endedAt
                  ? t('errors.invalid_period')
                  : t('edit.company.endedAtRequired')
                : undefined
            }
          >
            <Input
              size="sm"
              type="date"
              value={endedAt}
              onChange={(event) => setEndedAt(event.target.value)}
            />
          </Field>
        ) : null}
        <GoneNote gone={gone} />
        <FailureNote failure={failure} pending={pending} onReload={() => void reload()} />
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
            {t('edit.cancel')}
          </Button>
          <Button
            type="button"
            variant={action === 'remove' ? 'danger' : 'primary'}
            disabled={pending || endInvalid || gone}
            loading={pending}
            onClick={confirm}
          >
            {pending ? t('edit.saving') : t(`${key}.confirm`)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
