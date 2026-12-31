'use client'

import type { ReactNode } from 'react'

import {
  CodeBlock,
  Field,
  InfoPopover,
  OptionSelect,
  PageHeader,
  Skeleton,
  StatTile,
  cn,
} from '@/design-system'

import styles from './OperationsParts.module.css'

/** Placement and text roles shared by the operator pages. Appearance stays with the design system. */
export { styles as ops }

export function OperationsPage({
  title,
  description,
  back,
  actions,
  wide = false,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  back?: ReactNode
  actions?: ReactNode
  /** Cockpit and table pages use the full width of a large window. */
  wide?: boolean
  children: ReactNode
}) {
  return (
    <div className={cn(styles.page, wide && styles.pageWide)}>
      <PageHeader title={title} description={description} back={back} actions={actions} />
      {children}
    </div>
  )
}

export function InfoTip({ title, body }: { title: string; body: string }) {
  return (
    <InfoPopover label={title}>
      <p className={styles.strong}>{title}</p>
      <p className={styles.infoBody}>{body}</p>
    </InfoPopover>
  )
}

/** A heading or field name with its explanation behind the info control. */
export function HelpLabel({ label, help }: { label: string; help: string }) {
  return (
    <div className={styles.helpLabel}>
      <span className={styles.strong}>{label}</span>
      <InfoTip title={label} body={help} />
    </div>
  )
}

export function MetricGrid({
  columns = 4,
  children,
}: {
  columns?: 2 | 3 | 4 | 5
  children: ReactNode
}) {
  return (
    <div className={styles.metricGrid} data-columns={columns}>
      {children}
    </div>
  )
}

/** A named fact that is a word, a date or an id: the tile of a KPI with text sized as text. */
export function FactTile({ label, value }: { label: string; value: ReactNode }) {
  const text = <span className={styles.strong}>{value}</span>
  return <StatTile size="sm" label={label} value={text} />
}

/** A backend payload as readable JSON. Scrolls inside itself, never the page. */
export function JsonBlock({
  value,
  label,
  maxHeight = 'md',
}: {
  value: unknown
  label: string
  /** `none` shows everything; for payloads the reader must see without scrolling inside. */
  maxHeight?: 'sm' | 'md' | 'lg' | 'none'
}) {
  let text: string
  try {
    text = JSON.stringify(value ?? null, null, 2)
  } catch {
    text = String(value)
  }
  return (
    <CodeBlock label={label} maxHeight={maxHeight === 'none' ? undefined : maxHeight} wrap>
      {text}
    </CodeBlock>
  )
}

export function SelectField({
  label,
  value,
  options,
  onValueChange,
  disabled,
  description,
  info,
}: {
  label: ReactNode
  value: string
  options: ReadonlyArray<{ value: string; label: string }>
  onValueChange: (value: string) => void
  disabled?: boolean
  description?: ReactNode
  /** An `InfoTip` right after the label. */
  info?: ReactNode
}) {
  const name = info ? (
    <span className={styles.helpLabel}>
      {label}
      <span className={styles.labelInfo}>{info}</span>
    </span>
  ) : (
    label
  )
  return (
    <Field label={name} description={description}>
      <OptionSelect
        size="sm"
        value={value}
        // A stored value that is no longer offered stays readable.
        placeholder={value}
        options={options}
        onValueChange={onValueChange}
        disabled={disabled}
      />
    </Field>
  )
}

/** Placeholder rows in the shape of the list that is being read. */
export function LoadingRows({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div className={styles.stack} role="status" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} size="lg" />
      ))}
    </div>
  )
}
