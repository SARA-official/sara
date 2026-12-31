'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Badge,
  ColorSwatch,
  Button,
  MobileDrawer,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/design-system'
import { setContactsV2LabelMembership } from '@/lib/api/contacts'
import type { ContactsAuthIdentity } from '@/lib/queries/contacts'
import { ContactLabelsEditor } from '../labels/ContactLabelsEditor'
import { labelErrorKey } from '../labels/label-errors'
import type { LabelColor } from '../labels'
import { useNarrowScreen } from './useNarrowScreen'
import styles from './detail.module.css'

type MembershipWriter = (entityId: string, labelId: string, assigned: boolean) => Promise<unknown>

interface SharedProps {
  labels: ReadonlyArray<{
    id: string
    name: string
    color_key: string
    archived_at: string | null
  }>
  identity: ContactsAuthIdentity | null
  canWrite: boolean
  /** Called after Core stored a change, so the profile, the list and the rail read it back. */
  onChanged: () => void | Promise<void>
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

/**
 * The contact's labels in the head: one chip per label and, for a writing role, "+ Label", which
 * opens the picker in place (a popover; a bottom sheet on a phone). Without labels and without a
 * writing role nothing is rendered.
 */
export function ContactHeaderLabels(props: Props) {
  const { labels, identity, canWrite, onChanged } = props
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
  const tc = useTranslations('crm.contactsV2')
  const [open, setOpen] = useState(false)
  const mobile = useNarrowScreen()
  const [pendingIds, setPendingIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)

  if (!labels.length && !canWrite) return null

  async function remove(labelId: string) {
    setError(null)
    setPendingIds((ids) => [...ids, labelId])
    try {
      await setMembership(entityId, labelId, false)
      await onChanged()
    } catch (cause) {
      setError(t(`errors.${labelErrorKey(cause, entityKind)}`))
    } finally {
      setPendingIds((ids) => ids.filter((id) => id !== labelId))
    }
  }

  const trigger = (
    <Button
      variant="ghost"
      appearance="link"
      size="2xs"
      leadingIcon="action.create"
      aria-label={t(entityKind === 'company' ? 'changeForCompany' : 'changeForContact')}
      title={t(entityKind === 'company' ? 'changeForCompany' : 'changeForContact')}
      onClick={mobile ? () => setOpen(true) : undefined}
    >
      {t(entityKind === 'company' ? 'addToCompany' : 'addToContact')}
    </Button>
  )
  const editor = (hideTitle: boolean) => (
    <ContactLabelsEditor
      {...(entityKind === 'company'
        ? { entityKind: 'company' as const, entityId, setMembership }
        : { contactId: entityId })}
      assigned={labels}
      identity={identity}
      canWrite={canWrite}
      hideTitle={hideTitle}
      onChanged={onChanged}
    />
  )

  return (
    <div className={styles.labelRow}>
      {labels.length ? (
        <ul
          role="list"
          className={styles.labelList}
          aria-label={t(entityKind === 'company' ? 'assignLegendCompany' : 'assignLegend')}
        >
          {labels.map((label) => {
            const name = label.archived_at ? t('archivedName', { name: label.name }) : label.name
            return (
              <li key={label.id} className={styles.labelItem}>
                <Badge size="xs" icon={false}>
                  <span className={styles.labelContent}>
                    <ColorSwatch color={label.color_key as LabelColor} size="sm" />
                    <span className={styles.labelName} title={name}>
                      {name}
                    </span>
                    {canWrite ? (
                      <Button
                        iconOnly
                        icon="action.close"
                        variant="ghost"
                        size="3xs"
                        disabled={pendingIds.includes(label.id)}
                        aria-label={t('removeFromContact', { name })}
                        title={t('removeFromContact', { name })}
                        onClick={() => void remove(label.id)}
                      />
                    ) : null}
                  </span>
                </Badge>
              </li>
            )
          })}
        </ul>
      ) : null}
      {!canWrite ? null : mobile ? (
        <>
          {trigger}
          <MobileDrawer
            open={open}
            onOpenChange={setOpen}
            title={t('assignTitle')}
            closeLabel={tc('close')}
          >
            {open ? editor(true) : null}
          </MobileDrawer>
        </>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
          <PopoverContent
            align="start"
            side="bottom"
            sideOffset={6}
            width="xl"
            aria-label={t('assignTitle')}
          >
            {editor(false)}
          </PopoverContent>
        </Popover>
      )}
      {error ? (
        <p role="alert" className={styles.labelError}>
          {error}
        </p>
      ) : null}
    </div>
  )
}
