import { Badge } from '@/design-system'
import { cn } from '@/lib/utils'
import styles from './ux.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface DataScopeBadgeRowProps {
  provider?: string | null
  accountScope?: 'primary' | 'selected' | 'all' | null
  primaryAccountEmail?: string | null
  senderFilter?: string | null
  receiverFilter?: string | null
  subjectFilter?: string | null
  contentFilter?: string | null
  windowLabel?: string | null
  lastSyncAt?: string | null
  className?: string
  labels?: Partial<
    Record<
      | 'source'
      | 'scopeAll'
      | 'scopeSelected'
      | 'scopePrimary'
      | 'primary'
      | 'sender'
      | 'receiver'
      | 'subject'
      | 'content'
      | 'window'
      | 'lastSync',
      string
    >
  >
}

export function DataScopeBadgeRow({
  provider,
  accountScope,
  primaryAccountEmail,
  senderFilter,
  receiverFilter,
  subjectFilter,
  contentFilter,
  windowLabel,
  lastSyncAt,
  className,
  labels,
}: DataScopeBadgeRowProps) {
  const text = {
    source: labels?.source ?? 'Source',
    scopeAll: labels?.scopeAll ?? 'Scope: all accounts',
    scopeSelected: labels?.scopeSelected ?? 'Scope: selected account',
    scopePrimary: labels?.scopePrimary ?? 'Scope: primary account',
    primary: labels?.primary ?? 'Primary',
    sender: labels?.sender ?? 'Sender',
    receiver: labels?.receiver ?? 'Receiver',
    subject: labels?.subject ?? 'Subject',
    content: labels?.content ?? 'Content',
    window: labels?.window ?? 'Window',
    lastSync: labels?.lastSync ?? 'Last sync',
  }
  const scopeLabel =
    accountScope === 'all'
      ? text.scopeAll
      : accountScope === 'selected'
        ? text.scopeSelected
        : accountScope === 'primary'
          ? text.scopePrimary
          : null

  return (
    <div className={cn(styles.actions, className)}>
      {provider ? (
        <Badge size="xs" icon={false}>
          {text.source}: {provider}
        </Badge>
      ) : null}
      {scopeLabel ? (
        <Badge size="xs" icon={false}>
          {scopeLabel}
        </Badge>
      ) : null}
      {primaryAccountEmail ? (
        <Badge size="xs" icon={false}>
          {text.primary}: {primaryAccountEmail}
        </Badge>
      ) : null}
      {senderFilter ? (
        <Badge size="xs" icon={false}>
          {text.sender}: {senderFilter}
        </Badge>
      ) : null}
      {receiverFilter ? (
        <Badge size="xs" icon={false}>
          {text.receiver}: {receiverFilter}
        </Badge>
      ) : null}
      {subjectFilter ? (
        <Badge size="xs" icon={false}>
          {text.subject}: {subjectFilter}
        </Badge>
      ) : null}
      {contentFilter ? (
        <Badge size="xs" icon={false}>
          {text.content}: {contentFilter}
        </Badge>
      ) : null}
      {windowLabel ? (
        <Badge size="xs" icon={false}>
          {text.window}: {windowLabel}
        </Badge>
      ) : null}
      {lastSyncAt ? (
        <Badge size="xs" icon={false}>
          {text.lastSync}: {formatDisplayStamp(null, lastSyncAt, undefined, { style: STAMP.full })}
        </Badge>
      ) : null}
    </div>
  )
}
