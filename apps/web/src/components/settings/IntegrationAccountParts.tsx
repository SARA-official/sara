'use client'

import type { ReactNode } from 'react'

import {
  Alert,
  Button,
  InfoPopover as CanonicalInfoPopover,
  SaraIcon,
  StatusDot,
  type StatusDotProps,
} from '@/design-system'
import { cn } from '@/lib/utils'
import type { RowTone } from './integration-account-view'
import styles from './IntegrationAccounts.module.css'

/** The canonical (i) with the facts of one account: an optional reason, then label and value pairs. */
export function InfoPopover({
  label,
  title,
  reason,
  rows,
  className,
  children,
}: {
  label: string
  title?: string
  reason?: string | null
  rows?: Array<{ label: string; value: string }>
  className?: string
  children?: ReactNode
}) {
  return (
    <span className={cn(styles.info, className)}>
      <CanonicalInfoPopover
        label={label}
        triggerProps={{ onClick: (event) => event.stopPropagation() }}
      >
        <div className={styles.infoBody}>
          {title ? <h4 className={styles.infoTitle}>{title}</h4> : null}
          {reason ? (
            <Alert tone="warning" role="note" density="compact">
              <p className={styles.infoReason}>{reason}</p>
            </Alert>
          ) : null}
          {rows && rows.length > 0 ? (
            <dl className={styles.infoList}>
              {rows.map((row) => (
                <div key={row.label} className={styles.infoPair}>
                  <dt>{row.label}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {children}
        </div>
      </CanonicalInfoPopover>
    </span>
  )
}

/** Row tones of the account view in the words of the design system. */
export const STATE_TONE = {
  ok: 'success',
  info: 'info',
  warn: 'warning',
  danger: 'danger',
  idle: 'neutral',
} as const satisfies Record<RowTone, StatusDotProps['tone']>

/**
 * One account (or the Telegram link) as a native disclosure; the whole row opens it. It stays a `<details>`: the head
 * carries an (i) and an action, which an Accordion trigger (one button) cannot hold. The action steps aside while the
 * row is open, because the panel then shows the same action.
 */
export function AccountRow({
  id,
  open,
  onToggle,
  icon,
  address,
  provider,
  tone,
  word,
  time,
  action,
  info,
  children,
  detailsRef,
  dataAccount,
}: {
  id: string
  open: boolean
  onToggle: (open: boolean) => void
  icon: ReactNode
  address: string
  provider: string
  tone: RowTone
  word: string
  time?: ReactNode
  action?: ReactNode
  info?: ReactNode
  children: ReactNode
  detailsRef?: React.Ref<HTMLDetailsElement>
  dataAccount?: string
}) {
  return (
    <li className={styles.account} data-integration-account={dataAccount}>
      <details
        id={id}
        ref={detailsRef}
        open={open}
        onToggle={(event) => {
          if (event.target === event.currentTarget) onToggle(event.currentTarget.open)
        }}
      >
        <summary className={cn(styles.summary, styles.row)}>
          <span className={styles.icon}>{icon}</span>
          <span className={styles.who}>
            <span className={styles.address} title={address}>
              {address}
            </span>
            <span className={styles.provider}>{provider}</span>
          </span>
          <span className={styles.state}>
            <StatusDot tone={STATE_TONE[tone]}>{word}</StatusDot>
            {time}
          </span>
          <span className={styles.action}>{open ? null : action}</span>
          {info ?? <span aria-hidden="true" />}
          <SaraIcon name="action.expand" size="md" decorative className={styles.chevron} />
        </summary>
        <div className={styles.panel}>{children}</div>
      </details>
    </li>
  )
}

export function AccountGroup({
  title,
  help,
  children,
}: {
  title: string
  help?: { label: string; title: string; rows: Array<{ label: string; value: string }> }
  children: ReactNode
}) {
  return (
    <section className={styles.group}>
      <h3 className={styles.groupTitle}>
        {title}
        {help ? (
          <InfoPopover
            className={styles.groupHelp}
            label={help.label}
            title={help.title}
            rows={help.rows}
          />
        ) : null}
      </h3>
      <div className={styles.groupBody}>{children}</div>
    </section>
  )
}

export function DangerZone({
  title,
  text,
  actionLabel,
  loading,
  disabled,
  onAction,
}: {
  title: string
  text: string
  actionLabel: string
  loading?: boolean
  disabled?: boolean
  onAction: () => void
}) {
  return (
    <div className={styles.danger}>
      <p className={styles.dangerText}>
        <strong>{title}</strong>
        {text}
      </p>
      <Button
        variant="danger"
        size="sm"
        leadingIcon="action.delete"
        loading={loading}
        disabled={disabled}
        onClick={onAction}
      >
        {actionLabel}
      </Button>
    </div>
  )
}
