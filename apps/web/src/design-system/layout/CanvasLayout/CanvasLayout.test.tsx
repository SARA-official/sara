import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CANVAS_LAYOUT_TYPE, CanvasLayout } from './CanvasLayout'
import { CanvasLayoutPreview } from './CanvasLayout.preview'

const canvasLayoutCss = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/layout/CanvasLayout/CanvasLayout.module.css'),
  'utf8'
)

const baseProps = {
  canvas: <button type="button">Canvas node</button>,
  inspector: <button type="button">Inspector action</button>,
  canvasLabel: 'Workflow canvas',
  inspectorLabel: 'Selection inspector',
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('CanvasLayout', () => {
  it('declares the pan-and-zoom surface and inspector as independent owners', () => {
    const { container } = render(<CanvasLayout {...baseProps} />)

    expect(container.firstElementChild).toHaveAttribute('data-sara-layout', CANVAS_LAYOUT_TYPE)
    expect(screen.getByRole('region', { name: 'Workflow canvas' })).toHaveAttribute(
      'data-sara-scroll-owner',
      'canvas-pan-zoom'
    )
    expect(screen.getByRole('region', { name: 'Workflow canvas' })).toHaveAttribute(
      'data-sara-pan-zoom-owner',
      'true'
    )
    expect(screen.getByRole('region', { name: 'Selection inspector' })).toHaveAttribute(
      'data-sara-scroll-owner',
      'canvas-inspector'
    )
  })

  it('works without an inspector', () => {
    render(<CanvasLayout {...baseProps} inspector={null} />)

    expect(screen.getByRole('region', { name: 'Workflow canvas' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Selection inspector' })).not.toBeInTheDocument()
  })

  it('forwards pan-and-zoom input without owning feature state', () => {
    const onCanvasWheel = vi.fn()
    const onCanvasPointerDown = vi.fn()
    const onCanvasKeyDown = vi.fn()
    render(
      <CanvasLayout
        {...baseProps}
        onCanvasWheel={onCanvasWheel}
        onCanvasPointerDown={onCanvasPointerDown}
        onCanvasKeyDown={onCanvasKeyDown}
      />
    )
    const canvas = screen.getByRole('region', { name: 'Workflow canvas' })

    fireEvent.wheel(canvas, { deltaY: 20 })
    fireEvent.pointerDown(canvas, { pointerId: 1 })
    fireEvent.keyDown(canvas, { key: 'ArrowRight' })

    expect(onCanvasWheel).toHaveBeenCalledOnce()
    expect(onCanvasPointerDown).toHaveBeenCalledOnce()
    expect(onCanvasKeyDown).toHaveBeenCalledOnce()
  })

  it('warns in development when an owner contains another owner', async () => {
    vi.stubEnv('SARA_LAYOUT_WARNINGS_IN_TEST', '1')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    render(
      <CanvasLayout
        {...baseProps}
        inspector={<div data-sara-scroll-owner="nested-owner">Nested owner</div>}
      />
    )

    await waitFor(() => expect(warning).toHaveBeenCalled())
    warning.mockRestore()
  })

  it('keeps focused inspector content inside the inspector owner', () => {
    render(<CanvasLayout {...baseProps} />)
    const action = screen.getByRole('button', { name: 'Inspector action' })

    action.focus()

    expect(action).toHaveFocus()
    expect(action.closest('[data-sara-scroll-owner]')).toHaveAttribute(
      'data-sara-scroll-owner',
      'canvas-inspector'
    )
  })

  it('keeps pan-and-zoom separate from inspector scrolling and supplies scroll padding', () => {
    expect(canvasLayoutCss).toMatch(/\.canvas\s*\{[^}]*overflow:\s*hidden/s)
    expect(canvasLayoutCss).toMatch(/\.canvas\s*\{[^}]*touch-action:\s*none/s)
    expect(canvasLayoutCss).toMatch(/\.inspector\s*\{[^}]*overflow:\s*auto/s)
    expect(canvasLayoutCss).toMatch(/scroll-padding-block:\s*var\(--sara-space-16\)/)
  })

  it('renders deterministic German preview copy supplied by the caller', () => {
    render(
      <CanvasLayoutPreview
        copy={{
          canvasLabel: 'Ablaufdiagramm',
          inspectorLabel: 'Auswahldetails',
          canvasHeading: 'Planungsfläche',
          inspectorHeading: 'Auswahl',
          inspectorBody: 'Ein Arbeitsschritt ist ausgewählt.',
        }}
      />
    )

    expect(screen.getByRole('region', { name: 'Ablaufdiagramm' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Auswahldetails' })).toBeInTheDocument()
  })
})
