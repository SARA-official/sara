'use client'

import * as React from 'react'

import { Button } from '../Button'
import { Multiselect, MultiselectList, type MultiselectOption } from './Multiselect'
import styles from './Multiselect.module.css'

const OPTIONS: readonly MultiselectOption[] = [
  { value: 'sales', label: 'Sales', description: 'sales@example.test' },
  { value: 'support', label: 'Support desk for the long label case', description: 'support-desk@example.test' },
  { value: 'finance', label: 'Finance' },
]

/** Synthetic data only: the popover form with the icon trigger and the inline form. */
export function MultiselectPreview() {
  const [popoverValue, setPopoverValue] = React.useState<string[]>([])
  const [inlineValue, setInlineValue] = React.useState<string[]>(['sales'])
  const [compactValue, setCompactValue] = React.useState<string[]>(['finance'])
  const copy = {
    emptyMessage: 'No matches',
    label: 'Mailboxes',
    searchLabel: 'Search mailboxes',
    searchPlaceholder: 'Search mailboxes',
  }
  return (
    <div className={styles.previewStack}>
      <Multiselect
        {...copy}
        allLabel="All mailboxes"
        options={OPTIONS}
        value={popoverValue}
        onValueChange={setPopoverValue}
        trigger={<Button variant="neutral" size="sm" iconOnly icon="entity.mailbox" aria-label="Mailboxes" />}
      />
      <MultiselectList {...copy} options={OPTIONS} value={inlineValue} onValueChange={setInlineValue} />
      <MultiselectList
        {...copy}
        label="Mailboxes compact"
        density="compact"
        options={OPTIONS}
        value={compactValue}
        onValueChange={setCompactValue}
      />
    </div>
  )
}
