import { describe, it, expect } from 'vitest'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { loadMessages } from '../load-messages'
import {
  CONTACT_DETAIL_MESSAGE_PATHS,
  SHELL_MESSAGE_PATHS,
  mergeMessages,
  pageMessages,
  pageMessagePaths,
  pickMessagePaths,
  prepareClientCatalog,
} from '../client-catalog'

function documentRoutes(): string[] {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../app')
  function pages(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory() ? pages(join(directory, entry.name))
        : entry.name === 'page.tsx' ? [join(directory, entry.name)] : [])
  }
  return pages(root).map(file => '/' + relative(root, file).split(sep).slice(0, -1)
    .filter(part => !part.startsWith('(')).join('/'))
}

describe('route-scoped client copy', () => {
  it.each(['de', 'en'] as const)('retains %s calendar owner settings copy on both settings routes', async locale => {
    const all = await loadMessages(locale)
    for (const route of ['/settings/calendars', '/settings/briefing']) {
      expect(pageMessages(all, route)).toHaveProperty('calendar.ownerSettings.manage')
      expect(pageMessages(all, route)).toHaveProperty('calendar.ownerSettings.weights.3')
    }
  })

  it('retains English keys when a localized namespace has an invalid scalar shape', () => {
    const result = prepareClientCatalog(
      { section: 'broken namespace' },
      { section: { title: 'English title' } }
    )
    expect(result.fallbackMessages).toEqual({ section: { title: 'English title' } })
  })

  it.each(['de', 'en'] as const)(
    'keeps shared %s copy once and a complete fallback for unknown routes',
    async (locale) => {
      const all = await loadMessages(locale)
      const shell = pickMessagePaths(all, SHELL_MESSAGE_PATHS)
      expect(pageMessages(all, '/chat')).toEqual({})
      expect(mergeMessages(shell, pageMessages(all, null))).toEqual(all)
      expect(mergeMessages(shell, pageMessages(all, '/future-feature'))).toEqual(all)
      expect(pageMessages(all, '/')).toEqual({ start: all.start })
      expect(shell.settings).toHaveProperty('navigation')
      expect(shell.settings).toHaveProperty('aiRuntime')
      expect(shell.settings).toHaveProperty('proactive')
      // Shell siblings do not inherit the page template's provider. The real companion and
      // ordinary ChatScreen it embeds need this copy even on a cold Today load.
      expect(shell.companion).toEqual(all.companion)
      expect(shell.companion).toHaveProperty('title', 'SARA')
      expect(shell.chat).toEqual(all.chat)
      expect(shell.work).toHaveProperty('presentation')
      // Only the app-wide mail composer copy is shell copy (ComposerHost sits outside every route provider).
      const crmAll = all.crm as { contactsV2: { compose: unknown } }
      expect(shell.crm).toEqual({ contactsV2: { compose: crmAll.contactsV2.compose } })
      expect(pageMessages(all, null)).not.toEqual(pageMessages(all, '/chat'))
    }
  )
  it.each(['de', 'en'] as const)('keeps the complete %s Decide editor copy and inherits reader copy from the shell', async locale => {
    const all = await loadMessages(locale)
    const page = pageMessages(all, '/decide')
    const merged = mergeMessages(pickMessagePaths(all, SHELL_MESSAGE_PATHS), page)
    const crm = all.crm as { contactsV2: { compose: Record<string, unknown> } }
    expect(page).toEqual({})
    expect(pickMessagePaths(all, SHELL_MESSAGE_PATHS)).toHaveProperty('crm.contactsV2.compose', crm.contactsV2.compose)
    expect(merged).toHaveProperty('common.decideOptions')
    expect(merged).toHaveProperty('notifications.saraInfo')
    expect(merged).toHaveProperty('crm.contactsV2.compose', crm.contactsV2.compose)
    expect(page).not.toHaveProperty('dam')
  })
  it.each([
    ['/admin/runtime', 'settings.onboardingPrompt.title'],
    ['/admin/playground', 'settings.reviewCenter.forbidden.platformTitle'],
    ['/operations/imports', 'settings.integrationsPage.integration.archive.provider'],
    ['/operations/runtime/runs', 'work.reads.runStatuses.abandoned'],
    ['/companies', 'crm.companiesWorkspace.projects.sortBy'],
    ['/boards/board-id', 'work.media.codes.audioTooLarge'],
    ['/hats/hat-id/initiatives/initiative-id', 'crm.contactsV2.pickerPlaceholder'],
  ])('sends %s the copy its client components read (%s)', async (route, key) => {
    expect(pageMessages(await loadMessages('de'), route)).toHaveProperty(key)
  })
  it('selects a catalogue for every existing document route including nested pages', () => {
    const routes = documentRoutes()
    expect(routes.length).toBeGreaterThan(0)
    for (const route of routes) expect(pageMessagePaths(route), route).not.toBeNull()
  })
  it.each(['de', 'en'] as const)('retains %s nested feature copy without shipping unrelated pages', async locale => {
    const all = await loadMessages(locale)
    for (const route of documentRoutes()) {
      for (const path of pageMessagePaths(route)!) {
        let value: unknown = all
        for (const key of path.split('.')) {
          value = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
        }
        expect(value, `${locale} ${route} ${path}`).not.toBeUndefined()
      }
    }
    const contactsFamily = pageMessages(all, '/contacts/contact-id')
    expect(contactsFamily).toEqual(pageMessages(all, '/contacts'))
    const detail = pickMessagePaths(all, CONTACT_DETAIL_MESSAGE_PATHS)
    const contacts = mergeMessages(contactsFamily, detail)
    expect(contacts).toHaveProperty('crm.contactsV2')
    expect(contacts).toHaveProperty('knowledge')
    expect(contacts).toHaveProperty('dam.recordFiles')
    expect(contacts).not.toHaveProperty('settings')
    expect(contacts).not.toHaveProperty('calendar')
    expect(pageMessages(all, '/today')).toEqual({ today: all.today, tasks: { testData: (all.tasks as Record<string, unknown>).testData } })
    expect(pageMessages(all, '/calendar')).toHaveProperty('tasks.testData.page', (all.tasks as Record<string, Record<string, string>>).testData.page)
    expect(pageMessages(all, '/today')).not.toHaveProperty('tasks.toolbar')
    expect(pageMessages(all, '/calendar')).not.toHaveProperty('tasks.toolbar')
    const work = pageMessages(all, '/work')
    expect(work).toHaveProperty('tasks')
    expect(work).not.toHaveProperty('work.presentation')
    expect(pageMessages(all, '/employees/agent-id')).toHaveProperty('settings.employeeRuntime.overlayNotEffective')
    expect(pageMessages(all, '/admin/runtime')).toHaveProperty('settings.reviewCenter')
    expect(pageMessages(all, '/settings/data-model')).toHaveProperty('objects')
    expect(pageMessages(all, '/settings/inbound-email/rules')).toHaveProperty('email')
    const scoped = await loadMessages(locale, [
      ...pageMessagePaths('/contacts/contact-id')!,
      ...CONTACT_DETAIL_MESSAGE_PATHS,
    ])
    expect(Object.keys(scoped).sort()).toEqual(['crm', 'dam', 'knowledge'])
    expect(pageMessages(scoped, '/contacts/contact-id')).toEqual(contactsFamily)
    expect(pickMessagePaths(scoped, CONTACT_DETAIL_MESSAGE_PATHS)).toEqual(detail)
    expect(await loadMessages(locale, [])).toEqual({})
  })
  it('fills missing localized copy while keeping existing translated text and only required format fallbacks', () => {
    const result = prepareClientCatalog(
      { section: { existing: 'Deutsch', count: '{count} Dinge', literal: 'Nur Text' } },
      {
        section: {
          existing: 'English',
          count: '{count} things',
          literal: 'Plain text',
          missing: 'Fallback {name}',
        },
      }
    )
    expect(result.messages).toEqual({
      section: {
        existing: 'Deutsch',
        count: '{count} Dinge',
        literal: 'Nur Text',
        missing: 'Fallback {name}',
      },
    })
    expect(result.fallbackMessages).toEqual({ section: { count: '{count} things' } })
  })
})
