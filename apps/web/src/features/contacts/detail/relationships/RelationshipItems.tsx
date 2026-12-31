'use client'

import Link from 'next/link'
import { useId, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Avatar,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  type IconName,
} from '@/design-system'
import type { ContactRelationshipItem } from '@/lib/api/contacts-relations'
import { CountValue, type DetailCount } from '../DetailBlocks'
import { formatDate, internalHref } from '../data/LinkedSection'
import { rowActions, type RowAction } from './relationshipEditing'
import local from './relationships.module.css'

const CONTACT_RELATION_ROLES = [
  'introduced_by',
  'referred_by',
  'dislikes',
  'collaborator',
  'gatekeeper_for',
] as const
const PROJECT_ROLES = ['stakeholder', 'team_member', 'client', 'consultant', 'other'] as const

function includes<T extends string>(values: readonly T[], value: string | null): value is T {
  return value !== null && (values as readonly string[]).includes(value)
}

/**
 * The role as seen from this contact. Contact relation edges keep their stored direction: an
 * incoming `introduced_by` means this contact introduced the other contact, so the label is inverted.
 */
function useRoleLabel(item: ContactRelationshipItem): string | null {
  const t = useTranslations('crm.contactsV2.relations2')
  if (item.source_system === 'person' && includes(CONTACT_RELATION_ROLES, item.role)) {
    return t(
      `rel.relationshipRole.${item.role}.${item.direction === 'incoming' ? 'incoming' : 'outgoing'}`
    )
  }
  if (item.source_system === 'project' && includes(PROJECT_ROLES, item.role)) {
    return t(`rel.projectRole.${item.role}`)
  }
  return item.role
}

/** Everything Core returned about one link except its role, in reading order. */
function useFacts(item: ContactRelationshipItem): string[] {
  const t = useTranslations('crm.contactsV2.relations2')
  const tr = useTranslations('crm.contactsV2.detail3.relationships')
  const locale = useLocale()
  const from = formatDate(locale, item.valid_from)
  const to = formatDate(locale, item.valid_to)
  const percent = (value: number) =>
    new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(value)

  const facts: string[] = []
  if (item.authority === 'derived' && item.source_system !== 'graph') facts.push(t('rel.derived'))
  if (item.is_primary) facts.push(t('rel.primary'))
  if (item.is_current === false) {
    facts.push(
      item.source_system === 'initiative'
        ? t('rel.state.archived')
        : item.source_system === 'hat'
          ? t('rel.state.inactive')
          : t('rel.state.former')
    )
  }
  if (item.source_system === 'graph') {
    if (from || to) facts.push(t('rel.interactions', { from: from ?? '–', to: to ?? '–' }))
  } else if (item.source_system === 'hat') {
    if (from) facts.push(t('rel.assignedSince', { from }))
  } else if (from && to) {
    facts.push(t('rel.period', { from, to }))
  } else if (from) {
    // A link that has ended without a recorded end date is not "since …, still running".
    facts.push(
      item.is_current === false
        ? t('rel.period', { from, to: tr('endUnknown') })
        : tr('since', { from })
    )
  } else if (to) {
    facts.push(tr('until', { to }))
  }
  if (item.employment?.department) facts.push(item.employment.department)
  if (item.influence !== null) facts.push(t('rel.influence', { value: item.influence }))
  if (item.weight !== null) {
    facts.push(
      item.source_system === 'project'
        ? t('rel.involvement', { value: percent(item.weight) })
        : t('rel.weight', { value: percent(item.weight) })
    )
  }
  if (item.confidence !== null) facts.push(t('rel.confidence', { value: percent(item.confidence) }))
  return facts
}

function Facts({
  parts,
  role,
  emphasizeRole = false,
}: {
  parts: string[]
  role?: string | null
  emphasizeRole?: boolean
}) {
  if (!role && !parts.length) return null
  return (
    <span className={local.facts}>
      {role ? (
        <span className={emphasizeRole ? `${local.fact} ${local.role}` : local.fact}>{role}</span>
      ) : null}
      {parts.map((part, index) => (
        <span key={`${index}-${part}`} className={local.fact}>
          {part}
        </span>
      ))}
    </span>
  )
}

function TargetName({ item }: { item: ContactRelationshipItem }) {
  const tr = useTranslations('crm.contactsV2.detail3.relationships')
  const href = internalHref(item.target_ref.href)
  const name = item.target_name.trim() || tr('unnamed')
  return href ? (
    <Link href={href} className={local.link}>
      {name}
    </Link>
  ) : (
    <>{name}</>
  )
}

/** Notes and the evidence marker Core returned; evidence IDs themselves are never shown. */
function Notes({ item, className }: { item: ContactRelationshipItem; className: string }) {
  const t = useTranslations('crm.contactsV2.relations2')
  return (
    <>
      {item.notes ? <p className={className}>{item.notes}</p> : null}
      {item.evidence_refs.length ? <p className={className}>{t('rel.evidence')}</p> : null}
    </>
  )
}

/** The operational channel recorded on an employment link (not the contact's own channels). */
function WorkChannel({ item }: { item: ContactRelationshipItem }) {
  const tr = useTranslations('crm.contactsV2.detail3.relationships')
  const channel = [item.employment?.email, item.employment?.phone].filter(Boolean).join(' · ')
  return channel ? <p className={local.itemNote}>{tr('workChannel', { channel })}</p> : null
}

export function BelongingRow({ item, menu }: { item: ContactRelationshipItem; menu?: ReactNode }) {
  const role = useRoleLabel(item)
  const facts = useFacts(item)
  return (
    <li className={local.item}>
      <div className={local.itemBody}>
        <span className={local.itemTitle}>
          <TargetName item={item} />
        </span>
        {role || facts.length ? (
          <span className={local.itemMeta}>
            <Facts role={role} parts={facts} />
          </span>
        ) : null}
        <WorkChannel item={item} />
        <Notes item={item} className={local.itemNote} />
      </div>
      {menu ? <span className={local.itemMenu}>{menu}</span> : null}
    </li>
  )
}

/** First and last word ("Dr. Heinz Schnorr" is DS); without a name the avatar draws its person glyph. */
function initialsOf(name: string): string | undefined {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return undefined
  const last = words.length > 1 ? words[words.length - 1]!.charAt(0) : ''
  return `${words[0]!.charAt(0)}${last}`.toUpperCase()
}

export function ContactRow({ item, menu }: { item: ContactRelationshipItem; menu?: ReactNode }) {
  const role = useRoleLabel(item)
  const facts = useFacts(item)
  return (
    <li className={local.contact}>
      <Avatar
        decorative
        size="chat"
        name={item.target_name}
        initials={initialsOf(item.target_name)}
      />
      <div className={local.contactBody}>
        <p className={local.contactName}>
          <TargetName item={item} />
        </p>
        {role || facts.length ? (
          <p className={local.contactMeta}>
            <Facts role={role} parts={facts} emphasizeRole />
          </p>
        ) : null}
        <Notes item={item} className={local.contactMeta} />
      </div>
      {menu ? <span className={local.itemMenu}>{menu}</span> : null}
    </li>
  )
}

const ACTION_ICON: Record<RowAction, IconName> = {
  edit: 'action.edit',
  end: 'action.collapse',
  deactivate: 'action.toggleQuiet',
  reactivate: 'action.refresh',
  remove: 'action.delete',
}

/**
 * The writes Core offers for one row (`item.capabilities`), each opening its own form or
 * confirmation. Removing says what it removes for each kind; ending keeps history.
 */
export function RowMenu({
  item,
  onAction,
}: {
  item: ContactRelationshipItem
  onAction: (action: RowAction) => void
}) {
  const tr = useTranslations('crm.contactsV2.detail3.relationships')
  const actions = rowActions(item)
  if (!actions.length) return null
  const name = item.target_name.trim() || tr('unnamed')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          iconOnly
          icon="action.more"
          variant="ghost"
          size="2xs"
          aria-label={tr('menu.label', { name })}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.map((action) => (
          <DropdownMenuItem
            key={action}
            icon={ACTION_ICON[action]}
            variant={action === 'remove' ? 'danger' : 'primary'}
            onSelect={() => onAction(action)}
          >
            {action === 'remove' ? tr(`menu.remove.${item.source_system}`) : tr(`menu.${action}`)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A labelled sub-section of a card: uppercase heading, count, optional note, then its rows. */
export function SubSection({
  label,
  count,
  countReason,
  note,
  action,
  featureId,
  children,
}: {
  label: string
  count?: DetailCount | null
  /** Why the count is unknown, when it is. */
  countReason?: string
  note?: ReactNode
  /** The section's own add action (`+`), when Core offers one. */
  action?: ReactNode
  featureId: string
  children: ReactNode
}) {
  const headingId = useId()
  return (
    <section className={local.section} aria-labelledby={headingId} data-feature-id={featureId}>
      <div className={local.sectionHead}>
        <h3 id={headingId} className={local.sectionLabel}>
          {label}
        </h3>
        {count ? (
          <span className={local.sectionCount}>
            <CountValue count={count} reason={countReason} />
          </span>
        ) : null}
        {action ? <span className={local.sectionAction}>{action}</span> : null}
      </div>
      {note ? <p className={local.sectionNote}>{note}</p> : null}
      {children}
    </section>
  )
}
