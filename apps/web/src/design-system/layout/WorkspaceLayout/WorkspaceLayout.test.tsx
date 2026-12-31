import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkspaceLayout, WORKSPACE_LAYOUT_TYPE } from './WorkspaceLayout'

const workspaceLayoutCss = readFileSync(
  path.resolve(
    process.cwd(),
    'src/design-system/layout/WorkspaceLayout/WorkspaceLayout.module.css'
  ),
  'utf8'
)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('WorkspaceLayout', () => {
  it('keeps the shell fixed and declares one internal scroll owner', () => {
    const { container } = render(<WorkspaceLayout scrollRegionLabel="Task workspace" />)

    expect(container.firstElementChild).toHaveAttribute('data-sara-layout', WORKSPACE_LAYOUT_TYPE)
    expect(container.querySelectorAll('[data-sara-scroll-owner]')).toHaveLength(1)
    expect(screen.getByRole('region', { name: 'Task workspace' })).toHaveAttribute(
      'data-sara-scroll-owner',
      WORKSPACE_LAYOUT_TYPE
    )
  })

  it('keeps header and bottom bar outside its internal scroll owner', () => {
    render(
      <WorkspaceLayout
        scrollRegionLabel="Task workspace"
        header={<span>Workspace tools</span>}
        bottomBar={<span>Workspace actions</span>}
      >
        <button type="button">Last task</button>
      </WorkspaceLayout>
    )

    const owner = screen.getByRole('region', { name: 'Task workspace' })
    const action = screen.getByRole('button', { name: 'Last task' })
    action.focus()
    expect(owner).not.toContainElement(screen.getByText('Workspace tools'))
    expect(owner).not.toContainElement(screen.getByText('Workspace actions'))
    expect(owner).toContainElement(action)
    expect(action).toHaveFocus()
    expect(workspaceLayoutCss).toMatch(/scroll-padding-block-start:/)
    expect(workspaceLayoutCss).toMatch(/scroll-padding-block-end:/)
  })

  it('warns when consumer content introduces a competing full-height scroll owner', async () => {
    vi.stubEnv('SARA_LAYOUT_WARNINGS_IN_TEST', '1')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(
      <WorkspaceLayout scrollRegionLabel="Task workspace">
        <div data-sara-scroll-owner="consumer">Invalid nested owner</div>
      </WorkspaceLayout>
    )

    await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('nested')))
    warn.mockRestore()
  })
})
