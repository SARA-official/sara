'use client'

import * as React from 'react'

import { ChoiceList, type ChoiceListOption } from './ChoiceList'

export interface ChoiceListPreviewProps {
  /** Localized section label. */
  label: string
  /** Localized options; mark one `pending` to show a row the backend cannot do yet. */
  options: readonly ChoiceListOption[]
}

/** A single list as it sits inside a compact popover; the first choosable option starts selected. */
export function ChoiceListPreview({ label, options }: ChoiceListPreviewProps) {
  const [value, setValue] = React.useState<string | null>(options.find((option) => !option.pending)?.key ?? null)
  return <ChoiceList label={label} onValueChange={setValue} options={options} value={value} />
}
