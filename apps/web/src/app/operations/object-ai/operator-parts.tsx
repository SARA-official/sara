'use client'

import { useState, type ReactNode } from 'react'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Checkbox,
  InfoPopover,
  type IconName,
  type PrimitiveTone,
  cn,
} from '@/design-system'

import { ops } from '../_parts/OperationsParts'
import styles from './operator-parts.module.css'

/** Parts that Object AI and the Capability Engine share on top of the operations parts. */
export { styles as op }

export type OperatorTone = 'default' | 'good' | 'warn' | 'bad' | 'info'

const TONES: Record<OperatorTone, PrimitiveTone> = {
  default: 'neutral',
  good: 'success',
  warn: 'warning',
  bad: 'danger',
  info: 'info',
}

export function toneOf(tone: OperatorTone): PrimitiveTone {
  return TONES[tone]
}

/**
 * The info control on a text line: it keeps its target size but does not make the line taller.
 * `hover` also shows the text as a native tooltip, for help that is read in passing over many values.
 */
export function InlineInfo({
  title,
  body,
  hover = false,
}: {
  title: string
  body: string
  hover?: boolean
}) {
  return (
    <span className={styles.inlineInfo}>
      <InfoPopover label={title} triggerProps={hover ? { title: body } : undefined}>
        <p className={ops.strong}>{title}</p>
        <p className={cn(ops.text, styles.helpBody)}>{body}</p>
      </InfoPopover>
    </span>
  )
}

/** Text of any role with its explanation right behind it. */
export function LabelWithHelp({ label, help }: { label: string; help: string }) {
  return (
    <span className={styles.textWithHelp}>
      {label} <InlineInfo hover title={label} body={help} />
    </span>
  )
}

/** Status chip. The explanation sits beside the chip, never inside it. */
export function ToneBadge({
  children,
  tone = 'default',
  icon,
  help,
}: {
  children: ReactNode
  tone?: OperatorTone
  /** Another glyph than the one of the tone for a state that is no warning, `false` for a kind or a name. */
  icon?: IconName | false
  help?: { title: string; body: string }
}) {
  const badge = (
    <Badge size="xs" tone={TONES[tone]} icon={icon ?? (tone === 'default' ? false : undefined)}>
      {children}
    </Badge>
  )
  if (!help) return <span className={styles.badge}>{badge}</span>
  return (
    <span className={styles.labelWithHelp}>
      {badge}
      <InlineInfo hover title={help.title} body={help.body} />
    </span>
  )
}

/** One switchable rule: the whole line toggles the box. */
export function CheckRow({
  checked,
  onChange,
  children,
  framed = false,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  children: ReactNode
  framed?: boolean
}) {
  return (
    <label className={cn(styles.checkRow, framed && styles.checkRowFramed)}>
      <Checkbox
        size="sm"
        className={styles.checkBox}
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
      />
      <span className={styles.checkRowText}>{children}</span>
    </label>
  )
}

/** Technical detail that opens on demand. `help` stays reachable while the section is closed. */
export function Disclosure({
  title,
  openTitle = title,
  help,
  framed = false,
  children,
}: {
  title: string
  /** Name while it is open, when the closed name would be wrong then. */
  openTitle?: string
  help?: string
  /** An own card, for a section that stands on the page itself. */
  framed?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState('')
  const section = (
    <Accordion
      type="single"
      collapsible
      variant={framed ? 'card' : 'plain'}
      value={open}
      onValueChange={setOpen}
    >
      <AccordionItem value="content">
        <AccordionTrigger
          aside={
            help ? <span className={styles.disclosureHelpSpace} aria-hidden="true" /> : undefined
          }
        >
          {open ? openTitle : title}
        </AccordionTrigger>
        <AccordionContent>{children}</AccordionContent>
      </AccordionItem>
    </Accordion>
  )
  if (!help) return section
  return (
    <div className={styles.disclosureWithHelp}>
      {section}
      <span className={styles.disclosureHelp}>
        <InlineInfo hover title={title} body={help} />
      </span>
    </div>
  )
}
