import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { FilePicker } from './FilePicker'
import type { FilePickerLabels } from './FilePicker'

const labels: FilePickerLabels = {
  clearSearch: 'Clear search',
  list: 'Files',
  upload: 'Choose files',
  uploaded: 'Uploaded',
  done: 'Done',
  trayEmpty: 'No files selected',
  tray: () => 'Files selected',
  empty: 'No files',
  filteredEmpty: 'No matching files',
}

function renderPicker(props: Partial<React.ComponentProps<typeof FilePicker>> = {}) {
  return render(
    <FilePicker
      selectedIds={[]}
      onToggle={() => undefined}
      query=""
      onQueryChange={() => undefined}
      placeholder="Search files"
      onUpload={async () => undefined}
      onDone={() => undefined}
      formatMeta={() => ''}
      labels={labels}
      {...props}
    />
  )
}

describe('FilePicker upload input', () => {
  it('forwards archive filters and single-file selection to the native picker', () => {
    const { container } = renderPicker({ accept: '.olm,.pst', multiple: false })
    const input = container.querySelector('input[type="file"]')

    expect(input).toHaveAttribute('accept', '.olm,.pst')
    expect(input).not.toHaveAttribute('multiple')
  })

  it('keeps multi-file selection as the default', () => {
    const { container } = renderPicker()
    const input = container.querySelector('input[type="file"]')

    expect(input).toHaveAttribute('multiple')
    expect(input).not.toHaveAttribute('accept')
  })

  it('forwards consumer-controlled completion states to the existing Done button', () => {
    const { getByRole } = renderPicker({ doneDisabled: true, doneLoading: true })
    const done = getByRole('button', { name: 'Done' })

    expect(done).toBeDisabled()
    expect(done).toHaveAttribute('aria-busy', 'true')
  })
})
