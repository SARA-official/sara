'use client'

import { useContext, useState, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

import {
  Badge,
  Button,
  Card,
  ChipCombobox,
  Input,
  OptionSelect,
  SaraIcon,
  SegmentedControl as CanonicalSegmentedControl,
  cn,
  type IconName,
} from '@/design-system'

import styles from './SettingsControls.module.css'
import { UnsavedRowsContext } from './settings-save'

/**
 * Group and row shapes of the settings pages: a titled group, a surface with rows, a label on the
 * left and one canonical control on the right. They carry no data logic.
 */

/** An icon of the registry. Pages that still hand over a vendor glyph keep working. */
export type SettingsRowIcon = IconName | LucideIcon

function RowIcon({ icon }: { icon: SettingsRowIcon }) {
  if (typeof icon === 'string') return <SaraIcon name={icon} size="md" decorative />
  const Glyph = icon
  return <Glyph className={styles.vendorGlyph} aria-hidden="true" />
}

export type SettingsVisibility = 'workspace' | 'me' | 'sara' | 'public'

const VISIBILITY_ICON: Record<SettingsVisibility, IconName> = {
  workspace: 'navigation.contacts',
  me: 'action.lock',
  sara: 'action.lock',
  public: 'field.website',
}

export function SettingsGroup({
  title,
  description,
  visibility,
  visibilityLabel,
  visibilityHint,
  tone = 'default',
  footnote,
  headerAction,
  wrapDescription = false,
  padded = false,
  titleId,
  children,
  ...section
}: {
  title: ReactNode
  description?: ReactNode
  /** Who can see the fields of this group. Groups that are not about visibility leave it out. */
  visibility?: SettingsVisibility
  visibilityLabel?: string
  visibilityHint?: string
  tone?: 'default' | 'danger'
  footnote?: string
  /** A small control at the right end of the header line, e.g. an info tooltip. */
  headerAction?: ReactNode
  /**
   * Put the description on its own line below the title, where it wraps, instead of beside the
   * title cut off with an ellipsis when it does not fit (the default keeps the one-line header).
   */
  wrapDescription?: boolean
  /** Free content (tiles, tables, long forms) instead of rows: the card brings its padding. */
  padded?: boolean
  /** Id of the heading; it also names the section. */
  titleId?: string
  /** Left out when the group's content follows as blocks of its own: only the head is drawn. */
  children?: ReactNode
} & Omit<HTMLAttributes<HTMLElement>, 'title' | 'children' | 'className'> & {
    [data: `data-${string}`]: string | boolean | undefined
  }) {
  return (
    <section {...section} className={styles.group} aria-labelledby={titleId}>
      <div className={styles.groupHeader}>
        <h2 id={titleId} className={styles.groupTitle} data-tone={tone}>
          {title}
        </h2>
        {description ? (
          <p className={styles.groupDescription} data-wrap={wrapDescription || undefined}>
            {description}
          </p>
        ) : null}
        {(visibility && visibilityLabel) || headerAction ? (
          <div className={styles.groupAside}>
            {visibility && visibilityLabel ? (
              <Badge
                size="xs"
                title={visibilityHint}
                tone={visibility === 'public' ? 'info' : 'neutral'}
                icon={VISIBILITY_ICON[visibility]}
              >
                {visibilityLabel}
              </Badge>
            ) : null}
            {headerAction}
          </div>
        ) : null}
      </div>
      {children === undefined ? null : padded ? (
        <Card>
          <div className={styles.body}>{children}</div>
        </Card>
      ) : (
        <Card flush className={styles.rows}>
          {children}
        </Card>
      )}
      {footnote ? (
        <p className={styles.footnote}>
          <span className={styles.footnoteIcon}>
            <SaraIcon name="status.info" size="xs" decorative />
          </span>
          <span>{footnote}</span>
        </p>
      ) : null}
    </section>
  )
}

function RowText({ htmlFor, label, hint }: { htmlFor?: string; label: string; hint?: ReactNode }) {
  const unsaved = useContext(UnsavedRowsContext)
  // What is in the field did not reach the server: the row says so until a save succeeds.
  const marker = unsaved?.labels.has(label) ? (
    <span data-unsaved="true" className={styles.unsaved}>
      {unsaved.marker}
    </span>
  ) : null
  return (
    <>
      <span className={styles.label}>
        {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : label}
        {marker}
      </span>
      {hint ? <span className={styles.hint}>{hint}</span> : null}
    </>
  )
}

/** Label and hint on the left, one control on the right; the control wraps below on narrow widths. */
export function InlineRow({
  htmlFor,
  label,
  hint,
  icon,
  leading,
  wide = true,
  alignEnd = false,
  children,
}: {
  htmlFor?: string
  label: string
  hint?: ReactNode
  icon?: SettingsRowIcon
  /** A control of its own in front of the label — the profile photo. */
  leading?: ReactNode
  /** `true` gives the control the wide column of a form field; `false` sizes it to content. */
  wide?: boolean
  /** Keeps the control at the end edge also when it drops below the text (a save button). */
  alignEnd?: boolean
  /** The control. A row that only states something has none. */
  children?: ReactNode
}) {
  return (
    <div className={styles.inlineRow}>
      {leading}
      {icon ? (
        <span className={styles.rowIcon}>
          <RowIcon icon={icon} />
        </span>
      ) : null}
      <div className={styles.inlineText}>
        <RowText htmlFor={htmlFor} label={label} hint={hint} />
      </div>
      {children ? (
        <div
          className={styles.inlineControl}
          data-wide={wide || undefined}
          data-align-end={alignEnd || undefined}
        >
          {children}
        </div>
      ) : null}
    </div>
  )
}

/** Label and hint on top, a full-width control below. */
export function BlockRow({
  htmlFor,
  label,
  hint,
  icon,
  aside,
  children,
}: {
  htmlFor?: string
  label: string
  hint?: ReactNode
  /** With an icon, wrap the content in `BlockIndent` so it lines up with the label. */
  icon?: SettingsRowIcon
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <div className={styles.blockRow}>
      <div className={styles.blockHead}>
        {icon ? (
          <span className={styles.rowIcon}>
            <RowIcon icon={icon} />
          </span>
        ) : null}
        <div className={styles.blockText}>
          <RowText htmlFor={htmlFor} label={label} hint={hint} />
        </div>
        {aside ? <span className={styles.blockAside}>{aside}</span> : null}
      </div>
      {children}
    </div>
  )
}

/** Content of a `BlockRow` with an icon, aligned with its label from tablet width on. */
export function BlockIndent({ children }: { children: ReactNode }) {
  return <div className={styles.blockIndent}>{children}</div>
}

/** A field and the button that applies it, on one line. */
export function FieldWithAction({ children, action }: { children: ReactNode; action: ReactNode }) {
  return (
    <div className={styles.fieldWithAction}>
      <div className={styles.fieldGrow}>{children}</div>
      {action}
    </div>
  )
}

/** A value the page states without a control for it, in the column of the fields. */
export function RowValue({ children }: { children: ReactNode }) {
  return <span className={styles.value}>{children}</span>
}

/** One quiet, neutral line for something the page states but offers no control for. */
export function QuietRow({ children }: { children: ReactNode }) {
  return <p className={styles.quietRow}>{children}</p>
}

/** A group whose data could not be loaded: what is missing, and one way to try again. */
export function ErrorRow({
  message,
  retryLabel,
  onRetry,
}: {
  message: string
  retryLabel: string
  onRetry: () => void
}) {
  return (
    <div role="alert" className={styles.inlineRow}>
      <span className={cn(styles.inlineText, styles.label)}>{message}</span>
      <Button variant="neutral" size="sm" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  )
}

export interface SelectOption {
  value: string
  label: string
}

/** A fixed choice in the wide column of a row. */
export function SelectControl({
  id,
  value,
  options,
  onChange,
  disabled,
  ariaLabel,
}: {
  id?: string
  value: string
  options: readonly SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  ariaLabel?: string
}) {
  return (
    <OptionSelect
      id={id}
      aria-label={ariaLabel}
      size="sm"
      value={value}
      options={options}
      disabled={disabled}
      onValueChange={onChange}
    />
  )
}

/**
 * Thin adapter over the canonical design-system SegmentedControl (radiogroup semantics, same as
 * before). Legacy prop mapping: `label` -> `label`, `onChange` -> `onValueChange`,
 * `options[].label` string -> label, `disabled` -> `disabled`.
 */
export function SegmentedControl({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string
  value: string
  options: readonly SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
}) {
  return (
    <CanonicalSegmentedControl
      label={label}
      value={value}
      options={options}
      onValueChange={onChange}
      disabled={disabled}
      size="sm"
    />
  )
}

/** Free-text tags: Enter or comma adds, Backspace on the empty field removes the last one. */
export function ChipsField({
  id,
  label,
  values,
  onChange,
  placeholder,
  removeLabel,
}: {
  id: string
  /** Accessible name of the field, the label of its row. */
  label: string
  values: readonly string[]
  onChange: (values: string[]) => void
  placeholder: string
  removeLabel: (value: string) => string
}) {
  const [draft, setDraft] = useState('')
  return (
    <ChipCombobox
      id={id}
      label={label}
      appearance="boxed"
      suggestions={false}
      placeholder={placeholder}
      chips={values.map((value) => ({ value, label: value }))}
      onAdd={(value) => {
        if (!values.includes(value)) onChange([...values, value])
      }}
      onRemove={(value) => onChange(values.filter((item) => item !== value))}
      removeLabel={(chip) => removeLabel(chip.value)}
      parseText={(text) => text.trim() || null}
      options={[]}
      inputValue={draft}
      onInputValueChange={setDraft}
      emptyMessage={null}
    />
  )
}

export interface PairListItem {
  primary: string
  secondary: string
}

/** A short list of two-part entries with an inline "add" form. */
export function PairList({
  items,
  icon,
  addLabel,
  primaryPlaceholder,
  secondaryPlaceholder,
  secondaryInputType = 'text',
  confirmLabel,
  cancelLabel,
  removeLabel,
  onAdd,
  onRemove,
}: {
  items: readonly PairListItem[]
  icon: SettingsRowIcon
  addLabel: string
  primaryPlaceholder: string
  secondaryPlaceholder: string
  secondaryInputType?: 'text' | 'url'
  confirmLabel: string
  cancelLabel: string
  removeLabel: string
  onAdd: (primary: string, secondary: string) => void
  onRemove: (index: number) => void
}) {
  const [open, setOpen] = useState(false)
  const [primary, setPrimary] = useState('')
  const [secondary, setSecondary] = useState('')

  const close = () => {
    setOpen(false)
    setPrimary('')
    setSecondary('')
  }

  const submit = () => {
    if (!primary.trim() && !secondary.trim()) return
    onAdd(primary.trim(), secondary.trim())
    close()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      submit()
    }
    if (event.key === 'Escape') close()
  }

  return (
    <div className={styles.pairList}>
      {items.map((item, index) => (
        <div key={`${item.primary}-${item.secondary}-${index}`} className={styles.pairItem}>
          <span className={styles.pairIcon}>
            <RowIcon icon={icon} />
          </span>
          <span className={styles.pairText}>
            <span className={styles.pairPrimary}>{item.primary}</span>
            {item.secondary ? <span className={styles.pairSecondary}>{item.secondary}</span> : null}
          </span>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            icon="action.close"
            aria-label={removeLabel}
            title={removeLabel}
            onClick={() => onRemove(index)}
          />
        </div>
      ))}
      {open ? (
        <div className={styles.pairForm}>
          <div className={styles.pairField}>
            <Input
              autoFocus
              size="sm"
              value={primary}
              onChange={(event) => setPrimary(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder={primaryPlaceholder}
              aria-label={primaryPlaceholder}
            />
          </div>
          <div className={styles.pairField}>
            <Input
              type={secondaryInputType}
              size="sm"
              value={secondary}
              onChange={(event) => setSecondary(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder={secondaryPlaceholder}
              aria-label={secondaryPlaceholder}
            />
          </div>
          <Button size="sm" onClick={submit}>
            {confirmLabel}
          </Button>
          <Button variant="ghost" size="sm" onClick={close}>
            {cancelLabel}
          </Button>
        </div>
      ) : (
        <div className={styles.pairAdd}>
          <Button
            variant="ghost"
            size="sm"
            align="start"
            leadingIcon="action.create"
            onClick={() => setOpen(true)}
          >
            {addLabel}
          </Button>
        </div>
      )}
    </div>
  )
}
