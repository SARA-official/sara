'use client'

import { InfoPopover } from '../InfoPopover'

export interface TestMarkerInfoProps {
  label: string
  reasons: readonly (string | null | undefined)[]
}

/** Explain explicit test-data reasons without inferring classification from displayed content. */
export function TestMarkerInfo({ label, reasons }: TestMarkerInfoProps) {
  const distinct = [...new Set(reasons.filter((reason): reason is string => typeof reason === 'string' && reason.length > 0))]
  if (!distinct.length) return null
  return (
    <InfoPopover label={label} triggerProps={{ onClick: (event) => event.stopPropagation() }}>
      {distinct.map((reason) => <div key={reason}>{reason}</div>)}
    </InfoPopover>
  )
}
