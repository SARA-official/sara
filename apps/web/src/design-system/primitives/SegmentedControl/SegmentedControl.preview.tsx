'use client'

import * as React from 'react'

import { SegmentedControl } from './SegmentedControl'
import type { SegmentedControlSemantics, SegmentedControlSize } from './SegmentedControl'
import styles from './SegmentedControl.module.css'

export interface SegmentedControlPreviewProps {
  groupLabel: string
  options: readonly [string, string, string]
  disabledLabel: string
}

const semantics: readonly SegmentedControlSemantics[] = ['radiogroup', 'tablist', 'group']
const sizes: readonly SegmentedControlSize[] = ['sm', 'md']

export function SegmentedControlPreview({
  disabledLabel,
  groupLabel,
  options,
}: SegmentedControlPreviewProps) {
  const [value, setValue] = React.useState('a')
  const items = [
    { value: 'a', label: options[0], icon: 'action.search' as const },
    { value: 'b', label: options[1] },
    { value: 'c', label: options[2] },
    { value: 'd', label: disabledLabel, disabled: true },
  ]
  return (
    <div className={styles.previewGrid}>
      {semantics.flatMap((kind) =>
        sizes.map((size) => (
          <SegmentedControl
            key={`${kind}-${size}`}
            label={`${groupLabel} ${kind} ${size}`}
            options={items}
            semantics={kind}
            size={size}
            value={value}
            onValueChange={setValue}
          />
        ))
      )}
      <SegmentedControl
        label={`${groupLabel} compact`}
        semantics="group"
        size="compact"
        options={[
          { value: 'a', label: '', icon: 'navigation.initiatives', ariaLabel: options[0], title: options[0] },
          { value: 'b', label: '', icon: 'navigation.list', ariaLabel: options[1], title: options[1] },
          { value: 'c', label: '', icon: 'navigation.gantt', ariaLabel: options[2], title: options[2] },
          { value: 'd', label: '', icon: 'navigation.calendar', ariaLabel: disabledLabel, title: disabledLabel },
        ]}
        value={value}
        onValueChange={setValue}
      />
      <SegmentedControl
        label={`${groupLabel} compact text`}
        size="compact"
        options={items.slice(0, 3)}
        value={value}
        onValueChange={setValue}
      />
      <SegmentedControl
        fullWidth
        label={`${groupLabel} full`}
        options={items.slice(0, 3)}
        value={value}
        onValueChange={setValue}
      />
    </div>
  )
}
