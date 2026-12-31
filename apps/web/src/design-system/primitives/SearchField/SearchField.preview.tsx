'use client'

import * as React from 'react'

import { SearchField } from './SearchField'

export interface SearchFieldPreviewProps {
  clearLabel: string
  placeholder: string
  initialValue: string
}

export function SearchFieldPreview({
  clearLabel,
  initialValue,
  placeholder,
}: SearchFieldPreviewProps) {
  const [empty, setEmpty] = React.useState('')
  const [filled, setFilled] = React.useState(initialValue)
  return (
    <div style={{ display: 'grid', gap: 'var(--sara-density-section-gap)' }}>
      <SearchField clearLabel={clearLabel} placeholder={placeholder} value={empty} onChange={setEmpty} />
      <SearchField clearLabel={clearLabel} placeholder={placeholder} value={filled} onChange={setFilled} />
      <SearchField loading loadingLabel="Searching" clearLabel={clearLabel} placeholder={placeholder} value={filled} onChange={setFilled} />
      <SearchField disabled clearLabel={clearLabel} placeholder={placeholder} value="" onChange={() => undefined} />
    </div>
  )
}
