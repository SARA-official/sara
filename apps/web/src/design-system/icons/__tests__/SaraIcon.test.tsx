import { render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SaraIcon } from '../SaraIcon'
import { actionIconRegistry } from '../icon-registry.actions'
import { editorIconRegistry } from '../icon-registry.editor'
import { entityIconRegistry } from '../icon-registry.entities'
import { fieldIconRegistry } from '../icon-registry.fields'
import { navigationIconRegistry } from '../icon-registry.navigation'
import { statusIconRegistry } from '../icon-registry.status'
import { iconSizeTokens } from '../icon-tokens'
import type { IconName, IconSize } from '../icon-types'

const registries = {
  entity: entityIconRegistry,
  action: actionIconRegistry,
  status: statusIconRegistry,
  navigation: navigationIconRegistry,
  field: fieldIconRegistry,
  editor: editorIconRegistry,
}

const expectedNames = {
  entity: [
    'entity.aiModel',
    'entity.automation',
    'entity.company',
    'entity.contact',
    'entity.email',
    'entity.employee',
    'entity.event',
    'entity.file',
    'entity.initiative',
    'entity.mailbox',
    'entity.note',
    'entity.project',
    'entity.proposal',
    'entity.task',
    'entity.thread',
    'entity.workflow',
  ],
  action: [
    'action.approve',
    'action.archive',
    'action.branch',
    'action.call',
    'action.camera',
    'action.cancel',
    'action.changeTemplate',
    'action.close',
    'action.closeLeftPanel',
    'action.collapse',
    'action.collapseColumn',
    'action.columns',
    'action.companySetup',
    'action.copy',
    'action.create',
    'action.delete',
    'action.display',
    'action.download',
    'action.edit',
    'action.expand',
    'action.expandColumn',
    'action.favourite',
    'action.filter',
    'action.filterList',
    'action.forwardMessage',
    'action.hideContext',
    'action.keyboardShortcuts',
    'action.lock',
    'action.maximize',
    'action.mention',
    'action.merge',
    'action.minimize',
    'action.more',
    'action.moreCircle',
    'action.newThought',
    'action.openLeftPanel',
    'action.peek',
    'action.present',
    'action.record',
    'action.refresh',
    'action.reject',
    'action.reply',
    'action.replyAll',
    'action.restoreSize',
    'action.retry',
    'action.save',
    'action.search',
    'action.send',
    'action.sendUp',
    'action.showContext',
    'action.snooze',
    'action.sort',
    'action.sortOrder',
    'action.stop',
    'action.structureFlat',
    'action.structureGrouped',
    'action.switchWorkspace',
    'action.thumbsDown',
    'action.thumbsUp',
    'action.toggleQuiet',
    'action.toggleSidebar',
    'action.upload',
  ],
  status: [
    'status.blocked',
    'status.completed',
    'status.danger',
    'status.error',
    'status.failed',
    'status.frequent',
    'status.importance',
    'status.info',
    'status.lastInbound',
    'status.lastOutbound',
    'status.neverAnswered',
    'status.openWork',
    'status.paused',
    'status.pending',
    'status.prepared',
    'status.quiet',
    'status.recurring',
    'status.running',
    'status.success',
    'status.themeDark',
    'status.themeLight',
    'status.themeSystem',
    'status.unmatchedAddress',
    'status.urgency',
    'status.warning',
  ],
  navigation: [
    'navigation.activity',
    'navigation.approvals',
    'navigation.back',
    'navigation.behaviors',
    'navigation.calendar',
    'navigation.chat',
    'navigation.chevronLeft',
    'navigation.chevronRight',
    'navigation.chevronUp',
    'navigation.companies',
    'navigation.contacts',
    'navigation.decisions',
    'navigation.email',
    'navigation.external',
    'navigation.feed',
    'navigation.files',
    'navigation.forum',
    'navigation.forward',
    'navigation.gantt',
    'navigation.help',
    'navigation.history',
    'navigation.inbox',
    'navigation.initiatives',
    'navigation.knowledge',
    'navigation.knowledgeBase',
    'navigation.layoutGridCircles',
    'navigation.learnings',
    'navigation.list',
    'navigation.media',
    'navigation.menu',
    'navigation.more',
    'navigation.moreClosed',
    'navigation.moreOpen',
    'navigation.notes',
    'navigation.notifications',
    'navigation.overview',
    'navigation.plugin',
    'navigation.profile',
    'navigation.proposals',
    'navigation.runtime',
    'navigation.settings',
    'navigation.start',
    'navigation.tasks',
    'navigation.timeline',
    'navigation.views',
  ],
  field: [
    'field.checkbox',
    'field.computed',
    'field.date',
    'field.email',
    'field.multiSelect',
    'field.number',
    'field.relation',
    'field.select',
    'field.startDate',
    'field.text',
    'field.url',
    'field.user',
    'field.website',
  ],
  editor: [
    'editor.alignCenter',
    'editor.alignJustify',
    'editor.alignLeft',
    'editor.alignRight',
    'editor.bold',
    'editor.bulletList',
    'editor.clearFormatting',
    'editor.fontFamily',
    'editor.fontSize',
    'editor.highlight',
    'editor.horizontalRule',
    'editor.image',
    'editor.indent',
    'editor.italic',
    'editor.link',
    'editor.orderedList',
    'editor.outdent',
    'editor.redo',
    'editor.strike',
    'editor.table',
    'editor.textColor',
    'editor.underline',
    'editor.undo',
    'editor.unlink',
  ],
} as const

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SaraIcon', () => {
  it('renders every registered name across all six namespaces', () => {
    const names = Object.values(registries).flatMap((registry) =>
      Object.keys(registry)
    ) as IconName[]

    expect(names).toHaveLength(183)
    for (const name of names) {
      const { container, unmount } = render(<SaraIcon name={name} decorative />)
      expect(container.querySelector('svg')).not.toBeNull()
      unmount()
    }
  })

  it('renders in a Server Component-compatible context without client hooks', () => {
    const markup = renderToString(<SaraIcon name="navigation.knowledge" decorative />)

    expect(markup).toContain('<svg')
    expect(markup).toContain('aria-hidden="true"')
    expect(markup).toContain('stroke="currentColor"')
  })

  it('renders the knowledge navigation icon with an accessible name', () => {
    render(<SaraIcon name="navigation.knowledge" label="Knowledge" />)

    expect(screen.getByRole('img', { name: 'Knowledge' })).toBeInTheDocument()
  })

  it.each([
    ['action.thumbsUp', 'lucide-thumbs-up'],
    ['action.thumbsDown', 'lucide-thumbs-down'],
  ] as const)('renders %s with a currentColor fill and its stroke intact', (name, className) => {
    const { rerender } = render(<SaraIcon name={name} label="Feedback" filled={false} />)

    const icon = screen.getByRole('img', { name: 'Feedback' })
    expect(icon).toHaveClass(className)
    expect(icon).toHaveAttribute('fill', 'none')
    expect(icon).not.toHaveAttribute('data-filled')

    rerender(<SaraIcon name={name} label="Feedback" filled />)
    expect(icon).toHaveAttribute('fill', 'currentColor')
    expect(icon).toHaveAttribute('stroke', 'currentColor')
    expect(icon).toHaveAttribute('stroke-width', '2')
    expect(icon).toHaveAttribute('data-filled', 'true')
  })

  it.each([
    ['action.toggleSidebar', 'Toggle sidebar', 'lucide-panel-right-close'],
    ['action.switchWorkspace', 'Switch workspace', 'lucide-chevrons-up-down'],
    ['action.toggleQuiet', 'Toggle quiet mode', 'lucide-hand'],
  ] as const)('renders %s as the exact accessible semantic glyph', (name, label, className) => {
    render(<SaraIcon name={name} label={label} />)

    expect(screen.getByRole('img', { name: label })).toHaveClass(className)
  })

  it.each([
    ['field.text', 'Text field', 'lucide-align-left'],
    ['field.number', 'Number field', 'lucide-hash'],
    ['field.date', 'Date field', 'lucide-calendar-days'],
    ['field.select', 'Select field', 'lucide-circle-dot'],
    ['field.multiSelect', 'Multi select field', 'lucide-list-checks'],
    ['field.checkbox', 'Checkbox field', 'lucide-check-square2'],
    ['field.relation', 'Relation field', 'lucide-arrow-up-right'],
    ['field.user', 'User field', 'lucide-user-round'],
    ['field.url', 'URL field', 'lucide-external-link'],
  ] as const)('renders %s as the field-type glyph', (name, label, className) => {
    render(<SaraIcon name={name} label={label} />)

    expect(screen.getByRole('img', { name: label })).toHaveClass(className)
  })

  it.each([
    ['status.themeLight', 'Light theme', 'lucide-sun'],
    ['status.themeSystem', 'System theme', 'lucide-monitor'],
    ['status.themeDark', 'Dark theme', 'lucide-moon'],
  ] as const)('renders %s as the exact accessible semantic glyph', (name, label, className) => {
    render(<SaraIcon name={name} label={label} />)

    expect(screen.getByRole('img', { name: label })).toHaveClass(className)
  })

  it.each([
    ['action.toggleSidebar', 'lucide-panel-right-close'],
    ['action.switchWorkspace', 'lucide-chevrons-up-down'],
    ['action.toggleQuiet', 'lucide-hand'],
  ] as const)('server-renders %s without client hooks', (name, className) => {
    const markup = renderToString(<SaraIcon name={name} decorative />)

    expect(markup).toContain('<svg')
    expect(markup).toContain('aria-hidden="true"')
    expect(markup).toContain('stroke="currentColor"')
    expect(markup).toContain(className)
  })

  it('keeps the exact frozen vocabulary in every namespace', () => {
    for (const namespace of Object.keys(registries) as (keyof typeof registries)[]) {
      expect(Object.keys(registries[namespace]).sort()).toEqual(expectedNames[namespace])
    }
  })

  it('hides decorative icons and omits an accessible name', () => {
    const { container } = render(<SaraIcon name="entity.contact" decorative />)
    const icon = container.querySelector('svg')

    expect(icon).toHaveAttribute('aria-hidden', 'true')
    expect(icon).not.toHaveAttribute('aria-label')
    expect(icon).not.toHaveAttribute('role')
  })

  it('exposes a supplied accessible name', () => {
    render(<SaraIcon name="entity.contact" label="Contact" />)

    expect(screen.getByRole('img', { name: 'Contact' })).toBeInTheDocument()
  })

  it('renders nothing and warns for an unknown runtime name', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { container } = render(
      <SaraIcon name={'entity.runtime-missing' as IconName} decorative />
    )

    expect(container).toBeEmptyDOMElement()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('entity.runtime-missing'))
  })

  it('warns for unresolved unlabeled intent without inspecting a DOM parent', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(<SaraIcon name="action.more" />)

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('provide label or decorative'))
  })

  it.each(Object.keys(iconSizeTokens) as IconSize[])('maps %s to its token', (size) => {
    const { container } = render(<SaraIcon name="entity.contact" size={size} decorative />)
    const icon = container.querySelector('svg')

    // CSS variables are invalid values for the SVG `width`/`height`
    // attributes, so the token is applied via `style` instead.
    expect(icon).toHaveStyle({ width: iconSizeTokens[size], height: iconSizeTokens[size] })
    expect(icon?.getAttribute('width')).not.toContain('var(')
    expect(icon?.getAttribute('height')).not.toContain('var(')
  })

  it('falls back to the md token for an invalid runtime size', () => {
    const { container } = render(
      <SaraIcon name="entity.contact" size={'invalid' as IconSize} decorative />
    )

    expect(container.querySelector('svg')).toHaveStyle({ width: iconSizeTokens.md })
  })

  it('inherits currentColor under a dormant dark selector without a theme branch', () => {
    const { container } = render(
      <div className="dark">
        <SaraIcon name="status.success" decorative />
      </div>
    )
    const icon = container.querySelector('svg')

    expect(icon).toHaveAttribute('stroke', 'currentColor')
    expect(icon).not.toHaveAttribute('fill', expect.stringMatching(/^#/u))
  })
})
