import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Progress } from './Progress'

describe('Progress', () => {
  it('exposes bounded determinate values and visible status text', () => {
    render(<Progress label="Upload" statusText="4 of 10 files" value={4} min={0} max={10} />)
    const bar = screen.getByRole('progressbar')
    expect(bar).toHaveAttribute('aria-valuenow', '4')
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '10')
    expect(screen.getByText('4 of 10 files')).toBeVisible()
  })

  it('omits numeric values for indeterminate progress and keeps text', () => {
    render(<Progress label="Export" statusText="Preparing the file" />)
    const bar = screen.getByRole('progressbar')
    expect(bar).not.toHaveAttribute('aria-valuenow')
    expect(bar).toHaveAttribute('aria-valuetext', 'Preparing the file')
  })

  it('clamps ordinary values and normalizes invalid numeric ranges', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { rerender } = render(
      <Progress label="Upload" statusText="Complete" value={150} min={0} max={100} />
    )
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')

    rerender(<Progress label="Upload" statusText="Starting" value={5} min={10} max={5} />)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemin', '10')
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '110')
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '10')

    rerender(<Progress label="Upload" statusText="Waiting" value={Number.NaN} />)
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
    expect(warning).toHaveBeenCalled()
    warning.mockRestore()
  })
})
