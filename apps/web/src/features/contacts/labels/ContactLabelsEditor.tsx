'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import { Button, Skeleton, StateNotice } from '@/design-system'
import {
  ContactsV2HttpError,
  createContactsV2Label,
  setContactsV2LabelMembership,
} from '@/lib/api/contacts'
import {
  invalidateContactsV2Personal,
  useContactsV2Labels,
  type ContactsAuthIdentity,
} from '@/lib/queries/contacts'
import { LabelEditor } from './LabelEditor'
import { LabelPicker } from './LabelPicker'
import { labelErrorKey } from './label-errors'
import type { ContactLabel, LabelColor } from './types'
import styles from './labels.module.css'

type MembershipWriter = (entityId: string, labelId: string, assigned: boolean) => Promise<unknown>

interface SharedProps {
  /** The labels Core's detail read reports for the assigned contact or company. */
  assigned: ReadonlyArray<{
    id: string
    name: string
    color_key: string
    archived_at: string | null
  }>
  identity: ContactsAuthIdentity | null
  canWrite: boolean
  /** Called after Core stored a change, so the profile and the lists read it back. */
  onChanged: () => void | Promise<void>
  /** The surface around it already carries the heading (the mobile sheet's title). */
  hideTitle?: boolean
}

type Props = SharedProps &
  (
    | { entityKind?: 'contact'; contactId: string; entityId?: never; setMembership?: never }
    | {
        entityKind: 'company'
        entityId: string
        contactId?: never
        setMembership: MembershipWriter
      }
  )

const sameName = (a: string, b: string) =>
  a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()

/**
 * Per-entity label assignment, and the one place a label is created in the shared catalogue. Each tick is
 * its own write to Core (`PUT`/`DELETE /api/contacts/:id/labels/:labelId`) and takes effect at
 * once. A new label is created in the catalogue (`POST /api/contacts/labels`) and assigned to this
 * entity in the same step. An archived label can still be removed but not assigned again.
 */
export function ContactLabelsEditor(props: Props) {
  const { assigned, identity, canWrite, onChanged, hideTitle = false } = props
  const target =
    props.entityKind === 'company'
      ? { entityKind: 'company' as const, id: props.entityId, setMembership: props.setMembership }
      : {
          entityKind: 'contact' as const,
          id: props.contactId,
          setMembership: setContactsV2LabelMembership,
        }
  const { entityKind, id: entityId, setMembership } = target
  const t = useTranslations('crm.contactsV2.labels')
  const queryClient = useQueryClient()
  const catalogue = useContactsV2Labels(identity)
  const [selected, setSelected] = useState<string[]>(() => assigned.map((label) => label.id))
  const [pendingIds, setPendingIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const assignedKey = assigned.map((label) => label.id).join('|')
  const assignmentLabel = t(entityKind === 'company' ? 'assignLegendCompany' : 'assignLegend')
  // A refetch after a write (or a change elsewhere) is the truth; nothing is in flight then.
  useEffect(() => {
    if (!pendingIds.length) setSelected(assigned.map((label) => label.id))
  }, [assignedKey])

  const labels: ContactLabel[] = useMemo(() => {
    const active = (catalogue.data ?? [])
      .filter((label) => !label.archived_at)
      .map((label) => ({
        id: label.id,
        name: label.name,
        color: label.color_key as LabelColor,
        archived: false,
      }))
    const known = new Set(active.map((label) => label.id))
    const archivedAssigned = assigned
      .filter((label) => !known.has(label.id))
      .map((label) => ({
        id: label.id,
        name: label.archived_at ? t('archivedName', { name: label.name }) : label.name,
        color: label.color_key as LabelColor,
        archived: Boolean(label.archived_at),
      }))
    return [...active, ...archivedAssigned]
  }, [assigned, catalogue.data, t])

  async function change(labelId: string, next: boolean) {
    setError(null)
    setPendingIds((ids) => [...ids, labelId])
    setSelected((ids) => (next ? [...ids, labelId] : ids.filter((id) => id !== labelId)))
    try {
      await setMembership(entityId, labelId, next)
      await onChanged()
      return true
    } catch (cause) {
      // Core did not store it: the box goes back to what Core has.
      setSelected((ids) => (next ? ids.filter((id) => id !== labelId) : [...ids, labelId]))
      setError(t(`errors.${labelErrorKey(cause, entityKind)}`))
      return false
    } finally {
      setPendingIds((ids) => ids.filter((id) => id !== labelId))
    }
  }

  /** Creates the label, then gives it to this contact. A refused create throws to the form. */
  async function createAndAssign(input: { name: string; color: LabelColor }) {
    setError(null)
    const created = await createContactsV2Label({
      name: input.name,
      color_key: input.color,
      sort_order: catalogue.data?.length ?? 0,
    })
    setCreating(false)
    // The catalogue (this picker, the list rail) has one more label, whatever happens next.
    if (identity) await invalidateContactsV2Personal(queryClient, identity, 'labels')
    setPendingIds((ids) => [...ids, created.id])
    setSelected((ids) => [...ids, created.id])
    try {
      await setMembership(entityId, created.id, true)
      await onChanged()
    } catch (cause) {
      // The label exists now but this contact does not carry it: say exactly that.
      setSelected((ids) => ids.filter((id) => id !== created.id))
      setError(
        t(entityKind === 'company' ? 'createdNotAssignedCompany' : 'createdNotAssigned', {
          name: created.name,
          reason: t(`errors.${labelErrorKey(cause, entityKind)}`),
        })
      )
    } finally {
      setPendingIds((ids) => ids.filter((id) => id !== created.id))
    }
  }

  /** Core refused the name because a label already carries it: offer that label instead. */
  function conflictAction(cause: unknown, input: { name: string }) {
    if (!(cause instanceof ContactsV2HttpError) || labelErrorKey(cause) !== 'name_conflict')
      return null
    const existing = (catalogue.data ?? []).find((label) => sameName(label.name, input.name))
    if (!existing) return null
    if (existing.archived_at)
      return <p className={styles.hint}>{t('conflictArchived', { name: existing.name })}</p>
    if (selected.includes(existing.id))
      return (
        <p className={styles.hint}>
          {t(entityKind === 'company' ? 'conflictAssignedCompany' : 'conflictAssigned', {
            name: existing.name,
          })}
        </p>
      )
    return (
      <Button
        variant="neutral"
        size="sm"
        onClick={() => {
          setCreating(false)
          void change(existing.id, true)
        }}
      >
        {t('conflictAssign', { name: existing.name })}
      </Button>
    )
  }

  // With nothing to pick from, the only useful thing here is the form for the first label.
  const nothingToPick = Boolean(catalogue.data) && labels.length === 0
  const showCreate = canWrite && Boolean(catalogue.data) && (creating || nothingToPick)

  return (
    <section aria-label={t('assignTitle')} className={styles.labelPanel}>
      {hideTitle ? null : <h3>{t('assignTitle')}</h3>}
      {!canWrite ? (
        <p className={styles.hint}>
          {t(entityKind === 'company' ? 'assignReadOnlyCompany' : 'assignReadOnly')}
        </p>
      ) : null}
      {catalogue.isPending ? (
        <div role="status" aria-label={t('loadingCatalogue')} className={styles.skeletons}>
          <Skeleton size="md" />
          <Skeleton size="md" />
          <Skeleton size="md" />
        </div>
      ) : null}
      {catalogue.error ? (
        <StateNotice
          kind="error"
          message={t('error')}
          action={{ label: t('retry'), onAction: () => void catalogue.refetch() }}
        />
      ) : null}
      {catalogue.data && !nothingToPick ? (
        <LabelPicker
          labels={labels}
          selectedIds={selected}
          label={assignmentLabel}
          searchLabel={t('search')}
          emptyLabel={t('assignEmpty')}
          disabled={!canWrite}
          pendingIds={pendingIds}
          colorName={(color) => t(`colors.${color}`)}
          onChange={(id, next) => {
            const label = labels.find((item) => item.id === id)
            // Core refuses assigning an archived label; only removing it is offered.
            if (next && label?.archived) return
            void change(id, next)
          }}
        />
      ) : null}
      {error ? <StateNotice kind="error" message={error} /> : null}
      {showCreate ? (
        <div className={styles.labelCreate}>
          <h4>{t('createInline')}</h4>
          <LabelEditor
            submitLabel={t('createAndAssign')}
            nameLabel={t('name')}
            colorLabel={t('color')}
            errorLabel={t('errors.failed')}
            cancelLabel={nothingToPick ? undefined : t('cancel')}
            onCancel={nothingToPick ? undefined : () => setCreating(false)}
            colorName={(color) => t(`colors.${color}`)}
            describeError={(cause) => t(`errors.${labelErrorKey(cause)}`)}
            errorAction={conflictAction}
            onSubmit={createAndAssign}
          />
        </div>
      ) : canWrite && catalogue.data ? (
        <Button
          variant="ghost"
          size="sm"
          leadingIcon="action.create"
          onClick={() => setCreating(true)}
        >
          {t('createInline')}
        </Button>
      ) : null}
    </section>
  )
}
