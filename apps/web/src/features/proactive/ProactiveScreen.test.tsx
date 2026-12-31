import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import messages from '../../../messages/en/settings.json'
import messagesDe from '../../../messages/de/settings.json'
import notificationsEn from '../../../messages/en/notifications.json'
import chatEn from '../../../messages/en/chat.json'
import chatDe from '../../../messages/de/chat.json'
import notificationsDe from '../../../messages/de/notifications.json'
import { ProactiveScreen } from './ProactiveScreen'
import { MobileLayoutProvider } from '@/lib/hooks/useMobileLayout'
import layoutStyles from './ProactiveScreen.module.css'
import { proactiveApi, ProactiveApiError, type ProactiveEnvelope } from '@/lib/api/proactive'

const transport = vi.hoisted(() => ({
  cancel: vi.fn(),
  chat: vi.fn(),
  desktop: false,
  saved: vi.fn(),
  failed: vi.fn(),
  refreshNotifications: vi.fn(),
  owner: 'owner',
  tenant: 'tenant',
}))
vi.mock('@/lib/toast', () => ({
  toast: { confirmation: transport.saved, error: transport.failed },
}))
vi.mock('@/lib/hooks/useNotifications', () => ({
  useNotifications: () => ({ refreshNotifications: transport.refreshNotifications }),
}))
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: { id: transport.owner } }),
}))
vi.mock('@/lib/chat-queries', () => ({
  useCurrentChatTenantId: () => ({ data: transport.tenant, isSuccess: true, isFetching: false }),
  chatQueryKeys: { messages: (id: string) => ['chat', 'messages', id] },
  cancelActiveChatRun: (...args: unknown[]) => transport.cancel(...args),
}))
vi.mock('@/features/chat/ChatScreen', () => ({
  ChatScreen: (props: unknown) => {
    transport.chat(props)
    return <div data-testid="real-chat-slot" />
  },
}))
vi.mock('@/lib/api/proactive', async (original) => ({
  ...(await original<typeof import('@/lib/api/proactive')>()),
  proactiveApi: {
    get: vi.fn(),
    update: vi.fn(),
    pause: vi.fn(),
    wake: vi.fn(),
    reset: vi.fn(),
    history: vi.fn(),
  },
}))

function envelope(): ProactiveEnvelope {
  return {
    settings: {
      schema: 'sara.proactive.settings.v1',
      enabled: false,
      interval_minutes: 15,
      system_prompt: 'Owner identity',
      wake_prompt: '',
      model: null,
      tool_denylist: [],
      delta_sources: { mail: true, tasks: true, knowledge: true, activity: true },
      agent_id: 'agent',
      thread_id: 'fixed-thread',
      session_id: 'fixed-session',
      config_revision: 2,
      last_successful_wake_at: null,
      last_wake_id: null,
      delta_started_at: '2026-11-01T12:00:00Z',
    },
    config_revision: 2,
    needs_setup: false,
    session: {
      id: 'fixed-session',
      status: 'idle',
      active_run_id: null,
      next_recheck_at: null,
      compaction_generation: 0,
    },
    effective_model: { model: 'saved-model', status: 'available', error: null },
    models: [{ selection_model: 'saved-model', label: 'Saved model', provider_label: 'Provider' }],
    effective_tools: [
      {
        name: 'task_create',
        description: 'Create a task',
        available: true,
        blocked_by_user: false,
        blocked_by_platform: false,
        reason: null,
        authorization: 'approval',
      },
      {
        name: 'mail_send',
        description: 'Send mail',
        available: false,
        blocked_by_user: false,
        blocked_by_platform: true,
        reason: 'Platform policy',
        authorization: 'denied',
      },
    ],
    last_wake: null,
  }
}
function mount(locale: 'en' | 'de' = 'en') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale={locale}
        messages={{
          settings: locale === 'de' ? messagesDe : messages,
          notifications: locale === 'de' ? notificationsDe : notificationsEn,
          chat: locale === 'de' ? chatDe : chatEn,
        }}
        timeZone="UTC"
      >
        <MobileLayoutProvider>
          <ProactiveScreen />
        </MobileLayoutProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
  return client
}
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
})
beforeEach(() => {
  vi.resetAllMocks()
  transport.desktop = false
  transport.owner = 'owner'
  transport.tenant = 'tenant'
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: transport.desktop,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
  )
  vi.mocked(proactiveApi.get).mockResolvedValue(envelope())
  vi.mocked(proactiveApi.history).mockResolvedValue({
    entries: [],
    has_more: false,
    next_cursor: null,
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Proactive settings and fixed chat', () => {
  it.each([[], ['artifact_create'], ['artifact_create', 'presentation_create', 'presentation_revise', 'audio_presentation_create']].map((documents) => [documents]))(
    'saves the document switch through the denylist and preserves other restrictions (%j)', async (documents) => {
      const documentNames = ['artifact_create', 'presentation_create', 'presentation_revise', 'audio_presentation_create']
      const initial = envelope()
      // The group switch lives in the "Dokumente" group, which exists when the platform lists the document tools.
      initial.effective_tools.push(...documentNames.map((name) => ({
        name, description: 'Document tool', available: true, blocked_by_user: false,
        blocked_by_platform: false, reason: null, authorization: 'approval',
      })) as typeof initial.effective_tools)
      initial.settings.tool_denylist = ['task_create', ...documents]
      vi.mocked(proactiveApi.get).mockResolvedValue(initial)
      const saved = envelope()
      saved.settings.tool_denylist = documents.length === 0 ? ['task_create', ...documentNames] : ['task_create']
      saved.settings.config_revision = saved.config_revision = 3
      vi.mocked(proactiveApi.update).mockResolvedValue(saved)
      mount('de')
      fireEvent.click(await screen.findByRole('button', { name: messagesDe.proactive.advancedTools }))
      const toggle = await screen.findByRole('switch', { name: messagesDe.proactive.createDocuments })
      expect(toggle).toHaveAttribute('aria-checked', String(documents.length === 0))
      fireEvent.click(toggle)
      fireEvent.click(screen.getByRole('button', { name: messagesDe.proactive.save }))
      await waitFor(() => expect(proactiveApi.update).toHaveBeenCalledWith(2,
        expect.objectContaining({ tool_denylist: expect.arrayContaining(saved.settings.tool_denylist) })))
      expect(vi.mocked(proactiveApi.update).mock.calls[0][1].tool_denylist).toHaveLength(saved.settings.tool_denylist.length)
      await waitFor(() => expect(transport.saved).toHaveBeenCalled())
      expect(toggle).toHaveAttribute('aria-checked', String(documents.length !== 0))
    }
  )

  it('groups all tool labels, explains platform locks in details, and searches descriptions', async () => {
    const initial = envelope()
    initial.effective_tools = Object.keys(messagesDe.proactive.tools).map((name) => ({
      name, description: 'Model-only English text', available: name !== 'employee_hidden_work_create',
      blocked_by_user: false, blocked_by_platform: name === 'employee_hidden_work_create',
      reason_code: name === 'employee_hidden_work_create' ? 'internal_write_not_offered' : null,
    }))
    vi.mocked(proactiveApi.get).mockResolvedValue(initial)
    mount('de')
    fireEvent.click(await screen.findByRole('button', { name: messagesDe.proactive.advancedTools }))
    const toolCount = Object.keys(messagesDe.proactive.tools).length
    expect(screen.getByText(`${toolCount} von ${toolCount} Werkzeugen`)).toBeInTheDocument()
    const initiative = screen.getByRole('checkbox', { name: messagesDe.proactive.tools.initiative_update.label })
    const writeGroup = initiative.closest('section')!
    expect(within(writeGroup).getByRole('heading', { name: messagesDe.proactive.toolGroups.write })).toBeInTheDocument()
    const initiativeRow = initiative.closest('label')!.parentElement!
    fireEvent.click(within(initiativeRow).getByRole('button', { name: messagesDe.proactive.toolDetails }))
    expect(within(initiativeRow).getByText(messagesDe.proactive.tools.initiative_update.details)).toBeInTheDocument()
    for (const title of Object.values(messagesDe.proactive.toolGroups)) {
      expect(screen.getByRole('heading', { name: title, exact: true })).toBeInTheDocument()
    }
    const checkboxes = screen.getAllByRole('checkbox')
    const chatOnly = ['note_create', 'note_append'] as const
    for (const [name, tool] of Object.entries(messagesDe.proactive.tools)) {
      if ((chatOnly as readonly string[]).includes(name)) {
        // B never gets note tools: one hint line under "Schreiben", no checkbox to tick.
        expect(screen.getByText(messagesDe.proactive.chatOnlyNotes)).toBeInTheDocument()
        expect(checkboxes.find((element) => element.closest('label')?.textContent === tool.label)).toBeUndefined()
        continue
      }
      const checkbox = checkboxes.find((element) => element.closest('label')?.textContent === tool.label)
      expect(checkbox).toBeDefined()
      expect(checkbox).toHaveAccessibleName(tool.label)
    }
    const locked = screen.getByRole('checkbox', { name: messagesDe.proactive.tools.employee_hidden_work_create.label })
    expect(locked).toBeDisabled()
    const row = locked.closest('label')!.parentElement!
    fireEvent.click(within(row).getByRole('button', { name: messagesDe.proactive.toolDetails }))
    expect(within(row).getByText(messagesDe.proactive.platformUnavailable)).toBeInTheDocument()
    expect(within(row).getByText(messagesDe.proactive.tools.employee_hidden_work_create.details)).toBeInTheDocument()
    expect(screen.queryByText('Model-only English text')).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: messagesDe.proactive.searchTools }), { target: { value: 'Prozente' } })
    expect(screen.getByRole('checkbox', { name: messagesDe.proactive.tools.calculate.label })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: messagesDe.proactive.tools.task_create.label })).not.toBeInTheDocument()
  })

  it.each([undefined, false, true])('saves the persona checkbox with missing settings off and reloads the selected value (%s)', async (stored) => {
    const initial = envelope()
    initial.settings.include_sara_persona = stored
    vi.mocked(proactiveApi.get).mockResolvedValue(initial)
    const saved = envelope()
    saved.settings.include_sara_persona = stored !== true
    saved.config_revision = 3
    saved.settings.config_revision = 3
    vi.mocked(proactiveApi.update).mockResolvedValue(saved)
    mount()
    const checkbox = await screen.findByRole('checkbox', { name: messages.proactive.includeSaraPersona })
    expect(checkbox).toHaveAttribute('aria-checked', String(stored === true))
    expect(proactiveApi.update).not.toHaveBeenCalled()
    fireEvent.click(checkbox)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(proactiveApi.update).toHaveBeenCalledWith(2, {
      system_prompt: initial.settings.system_prompt,
      wake_prompt: initial.settings.wake_prompt,
      model: initial.settings.model,
      interval_minutes: initial.settings.interval_minutes,
      prepare_mail_drafts: true,
      include_sara_persona: stored !== true,
      tool_denylist: initial.settings.tool_denylist,
      delta_sources: initial.settings.delta_sources,
    }))
    await waitFor(() => expect(transport.saved).toHaveBeenCalledWith({ title: messages.proactive.saved }))
    expect(checkbox).toHaveAttribute('aria-checked', String(stored !== true))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    vi.mocked(proactiveApi.get).mockResolvedValue(saved)
    fireEvent.click(screen.getByRole('button', { name: 'Load latest revision' }))
    await waitFor(() => expect(transport.saved).toHaveBeenCalledWith({ title: messages.proactive.reloaded }))
    expect(checkbox).toHaveAttribute('aria-checked', String(stored !== true))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('allows an empty Proactive prompt only with the persona selected and disables the checkbox while saving', async () => {
    const initial = envelope()
    initial.needs_setup = true
    initial.settings.system_prompt = ''
    vi.mocked(proactiveApi.get).mockResolvedValue(initial)
    const saved = envelope()
    saved.settings.system_prompt = ''
    saved.settings.include_sara_persona = true
    saved.config_revision = 3
    saved.settings.config_revision = 3
    let completeSave!: (value: ProactiveEnvelope) => void
    vi.mocked(proactiveApi.update).mockImplementation(() => new Promise((resolve) => { completeSave = resolve }))
    mount('de')
    const checkbox = await screen.findByRole('checkbox', { name: messagesDe.proactive.includeSaraPersona })
    const save = screen.getByRole('button', { name: messagesDe.proactive.save })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText(messagesDe.proactive.wakePrompt), { target: { value: 'Existing wake instruction' } })
    expect(save).toBeDisabled()
    fireEvent.click(checkbox)
    expect(save).toBeEnabled()
    fireEvent.click(save)
    await waitFor(() => expect(proactiveApi.update).toHaveBeenCalledWith(2,
      expect.objectContaining({ system_prompt: '', include_sara_persona: true })))
    expect(checkbox).toBeDisabled()
    await act(async () => completeSave(saved))
    await waitFor(() => expect(checkbox).toBeEnabled())
    expect(checkbox).toBeChecked()
    expect(transport.chat).toHaveBeenLastCalledWith(expect.objectContaining({ proactiveSendDisabled: false }))
  })

  it.each([undefined, false])('saves the mail draft switch and defaults missing settings to on (%s)', async (stored) => {
    const initial = envelope()
    initial.settings.prepare_mail_drafts = stored
    vi.mocked(proactiveApi.get).mockResolvedValue(initial)
    const saved = envelope()
    saved.settings.prepare_mail_drafts = stored === false
    saved.config_revision = 3
    saved.settings.config_revision = 3
    vi.mocked(proactiveApi.update).mockResolvedValue(saved)
    mount()
    const toggle = await screen.findByRole('switch', { name: 'Prepare email drafts' })
    if (stored === false) expect(toggle).not.toBeChecked()
    else expect(toggle).toBeChecked()
    expect(proactiveApi.update).not.toHaveBeenCalled()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(proactiveApi.update).toHaveBeenCalledWith(
      2,
      expect.objectContaining({ prepare_mail_drafts: stored === false })
    ))
    await waitFor(() => expect(transport.saved).toHaveBeenCalled())
    if (stored === false) expect(toggle).toBeChecked()
    else expect(toggle).not.toBeChecked()
  })
  it('uses the shared visual viewport while layout height stays tall and keeps the focused mobile field reachable', async () => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 844)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    mount()
    await screen.findByTestId('real-chat-slot')
    const workspace = document.querySelector('[data-proactive-screen]')!
    vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue({
      top: 52,
      height: 728,
      width: 390,
    } as DOMRect)
    const field = screen.getByLabelText('System prompt')
    const reveal = vi.fn()
    Object.defineProperty(field, 'scrollIntoView', { configurable: true, value: reveal })
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(field).toHaveFocus()
    const settings = screen.getByRole('complementary', { name: 'Settings' })
    await waitFor(() =>
      expect(settings.style.getPropertyValue('--proactive-editor-height')).toBe('728px')
    )
    act(() => {
      viewport.height = 390
      viewport.dispatchEvent(new Event('resize'))
    })
    await waitFor(() =>
      expect(settings.style.getPropertyValue('--proactive-editor-height')).toBe('338px')
    )
    expect(window.innerHeight).toBe(844)
    expect(workspace).toHaveAttribute('data-keyboard-open', 'true')
    expect(reveal).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
    expect(screen.getByRole('button', { name: 'Close settings' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(document.querySelectorAll('[data-proactive-form-scroller]')).toHaveLength(1)
    expect(
      screen.getByRole('button', { name: 'Save' }).closest('[data-proactive-form-scroller]')
    ).toBeNull()
    expect(
      screen
        .getByRole('button', { name: 'Close settings' })
        .closest('[data-proactive-form-scroller]')
    ).toBeNull()
    expect(screen.getByRole('button', { name: 'Activate' })).toHaveAccessibleName('Activate')
    expect(screen.getByRole('button', { name: 'Settings' }).querySelector('svg')).not.toBeNull()
    act(() => {
      viewport.offsetTop = 90
      viewport.dispatchEvent(new Event('scroll'))
    })
    await waitFor(() =>
      expect(settings.style.getPropertyValue('--proactive-editor-top')).toBe('38px')
    )
    expect(settings.style.getPropertyValue('--proactive-editor-height')).toBe('390px')
  })

  it('keeps the only header in the collapsible settings column and retains the same mounted draft and chat', async () => {
    transport.desktop = true
    mount()
    await screen.findByTestId('real-chat-slot')
    const header = screen.getByRole('banner')
    const column = header.parentElement!
    const chat = screen.getByRole('main', { name: 'Proactive chat' })
    expect(column).toHaveClass(layoutStyles.settingsColumn)
    expect(chat.parentElement).toBe(column.parentElement)
    const prompt = screen.getByLabelText('System prompt')
    fireEvent.change(prompt, { target: { value: 'Keep this draft' } })
    const gear = within(header).getByRole('button', { name: 'Settings', expanded: true })
    fireEvent.click(gear)
    expect(column).toHaveClass(layoutStyles.settingsCollapsed)
    expect(gear).toHaveAttribute('aria-expanded', 'false')
    expect(within(header).getAllByRole('button')).toHaveLength(5)
    fireEvent.click(gear)
    expect(column).not.toHaveClass(layoutStyles.settingsCollapsed)
    expect(screen.getByLabelText('System prompt')).toBe(prompt)
    expect(prompt).toHaveValue('Keep this draft')
    expect(screen.getByTestId('real-chat-slot')).toBeInTheDocument()
    const css = readFileSync(
      path.resolve(process.cwd(), 'src/features/proactive/ProactiveScreen.module.css'),
      'utf8'
    )
    expect(css).toMatch(
      /\.tabs \{[^}]*height: var\(--sara-measure-command-bar\);[^}]*padding-inline: var\(--sara-space-4\);/
    )
    expect(css).not.toMatch(/\.headerIcon/)
    expect(css).toMatch(/\.actionSlot \{[^}]*width: var\(--sara-density-hit-target\);/)
    expect(css).toMatch(/\.settingsCollapsed \{[^}]*flex-basis: var\(--sara-control-height-lg\);/)
  })

  it('uses DS model and cadence controls, chevron disclosures, a labelled activity checkbox and one global save confirmation without an inline saved band', async () => {
    const saved = envelope()
    saved.settings.interval_minutes = 30
    saved.config_revision = 3
    vi.mocked(proactiveApi.update).mockResolvedValueOnce(saved)
    mount()
    await screen.findByTestId('real-chat-slot')
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeInTheDocument()
    const cadence = screen.getByRole('combobox', { name: 'Cadence' })
    fireEvent.click(cadence)
    fireEvent.click(await screen.findByRole('option', { name: '30 min' }))
    const activity = screen.getByRole('checkbox', { name: 'Other chats' })
    expect(activity.tagName).toBe('BUTTON')
    expect(screen.queryByText(messages.proactive.activityCoverage)).not.toBeInTheDocument()
    const coverage = screen.getByRole('button', { name: 'Coverage details' })
    expect(coverage.querySelector('svg')).not.toBeNull()
    fireEvent.click(coverage)
    expect(screen.getByText(messages.proactive.activityCoverage)).toBeVisible()
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeEnabled()
    expect(save.closest('[data-proactive-form-scroller]')).toBeNull()
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()
    fireEvent.click(save)
    await waitFor(() =>
      expect(proactiveApi.update).toHaveBeenCalledWith(
        2,
        expect.objectContaining({ interval_minutes: 30 })
      )
    )
    await waitFor(() => expect(transport.saved).toHaveBeenCalledTimes(1))
    expect(transport.saved).toHaveBeenCalledWith({ title: 'Saved' })
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()
  })

  it('shows hover and focus labels for all four controls including disabled action reasons', async () => {
    mount()
    await screen.findByTestId('real-chat-slot')
    const activate = within(screen.getByRole('banner')).getByRole('button', { name: 'Activate' })
    fireEvent.pointerMove(activate, { pointerType: 'mouse' })
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Activate')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    for (const [name, explanation] of [
      ['Activate', 'Activate'],
      ['Wake', 'Turn automation on first.'],
      ['Settings', 'Settings'],
      ['Reset history', 'Reset history'],
    ]) {
      const button = within(screen.getByRole('banner')).getByRole('button', { name })
      const trigger = button.hasAttribute('disabled') ? button.parentElement! : button
      fireEvent.focus(trigger)
      expect(await screen.findByRole('tooltip')).toHaveTextContent(explanation)
      fireEvent.blur(trigger)
      await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    }
    expect(proactiveApi.pause).not.toHaveBeenCalled()
    expect(proactiveApi.wake).not.toHaveBeenCalled()
  })

  it('owns full workspace width even when mobile settings hide the in-flow chat, and preserves the desktop split', async () => {
    const css = readFileSync(
      path.resolve(process.cwd(), 'src/features/proactive/ProactiveScreen.module.css'),
      'utf8'
    )
    expect(css).toMatch(
      /@media \(min-width: 1024px\)[\s\S]*\.settingsColumn \{[^}]*flex: 0 0 var\(--sara-measure-side-rail\);[^}]*width: var\(--sara-measure-side-rail\);/
    )
    // The rail token keeps the former 20rem column.
    expect(
      readFileSync(path.resolve(process.cwd(), 'src/design-system/tokens/measures.css'), 'utf8')
    ).toMatch(/--sara-measure-side-rail: 320px;/)
    expect(css).toMatch(/\.chat \{[^}]*min-width: 0;[^}]*flex: 1 1 0%;/)
    expect(css).toMatch(/\.screen \{[^}]*min-width: 0;[^}]*width: 100%;[^}]*flex: 1 1 0%;/)
    expect(css).toMatch(
      /@media \(max-width: 1023px\)[\s\S]*\.settings :is\(input:not\(\[type='checkbox'\]\):not\(\[type='radio'\]\), select\) \{\s*font-size: max\(16px, var\(--sara-text-body-size\)\);/
    )
    // Text areas get the same floor from the design-system Textarea itself.
    expect(
      readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Textarea/Textarea.module.css'), 'utf8')
    ).toMatch(/@media \(max-width: 1023px\) \{\s*\.textarea \{\s*font-size: max\(16px, var\(--sara-text-body-size\)\);/)
    expect(css).toMatch(/\.settingsOpen \{[^}]*position: absolute;[^}]*inset-inline: 0;/)
    mount()
    await screen.findByTestId('real-chat-slot')
    const settings = screen.getByRole('complementary', { name: 'Settings' })
    const chat = screen.getByRole('main', { name: 'Proactive chat' })
    expect(settings).toHaveClass(layoutStyles.settings)
    expect(chat).toHaveClass(layoutStyles.chat)
    expect(settings).not.toHaveClass(layoutStyles.settingsOpen)
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(settings).toHaveClass(layoutStyles.settingsOpen)
    expect(chat).toHaveClass(layoutStyles.chatHidden)
    expect(document.querySelector('[data-proactive-screen]')).toHaveClass(layoutStyles.screen)
    expect(document.querySelector('[data-proactive-screen]')).toHaveAttribute(
      'data-settings-open',
      'true'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }))
    expect(settings).not.toHaveClass(layoutStyles.settingsOpen)
    expect(chat).not.toHaveClass(layoutStyles.chatHidden)
  })

  it.each([
    [
      'de',
      'Aktivieren',
      'Einstellungen',
      'Wecken',
      'Verlauf zurücksetzen',
      'Automatik: Aus · Kein aktiver Lauf',
    ],
    ['en', 'Activate', 'Settings', 'Wake', 'Reset history', 'Automation: Off · No active run'],
  ] as const)(
    'uses compact accessible actions and on-demand history in %s',
    async (locale, activation, settings, wake, reset, status) => {
      mount(locale)
      const action = await screen.findByRole('button', { name: activation, pressed: false })
      expect(action).toHaveAccessibleName(activation)
      expect(action.querySelector('svg')).not.toBeNull()
      expect(screen.getByRole('button', { name: settings }).querySelector('svg')).not.toBeNull()
      const header = screen.getByRole('banner')
      expect(within(header).getAllByRole('button')).toHaveLength(5)
      expect(within(header).getByRole('button', { name: wake })).toBeDisabled()
      expect(within(header).getByRole('button', { name: reset })).toBeEnabled()
      expect(within(header).getByText(status)).toBeInTheDocument()
      expect(within(header).queryByText(/Experimental|Experimentell/)).not.toBeInTheDocument()
      expect(within(header).getByRole('button', { name: settings })).toHaveAttribute(
        'data-appearance',
        'toolbar'
      )
      expect(screen.queryByRole('switch')).not.toBeInTheDocument()
      expect(
        screen.queryByText(locale === 'de' ? messagesDe.proactive.historyAndDetails : messages.proactive.historyAndDetails)
      ).toBeInTheDocument()
      expect(proactiveApi.history).not.toHaveBeenCalled()
      fireEvent.click(screen.getByText(locale === 'de' ? messagesDe.proactive.historyAndDetails : messages.proactive.historyAndDetails))
      await waitFor(() => expect(proactiveApi.history).toHaveBeenCalledOnce())
    }
  )

  it('keeps chat primary while automation is off and collapses technical source data', async () => {
    mount()
    await screen.findByTestId('real-chat-slot')
    expect(transport.chat).toHaveBeenCalledWith({
      variant: 'proactive',
      fixedThreadId: 'fixed-thread',
      proactiveSendDisabled: false,
    })
    expect(screen.getByRole('button', { name: 'Wake' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Stop run' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Activate' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    expect(screen.getByRole('checkbox', { name: 'Mail' })).toBeChecked()
    expect(screen.queryByText('Send mail')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText(messages.proactive.advancedTools))
    expect(screen.getByRole('checkbox', { name: 'mail send', exact: true })).toBeDisabled()
    const mailRow = screen
      .getByRole('checkbox', { name: 'mail send', exact: true })
      .closest('label')!.parentElement!
    fireEvent.click(within(mailRow).getByRole('button', { name: 'Details' }))
    expect(
      within(mailRow).getAllByText(messages.proactive.platformUnavailable, { exact: true }).length
    ).toBeGreaterThan(0)
    expect(screen.getByText('Companion · Planned')).toHaveAttribute('aria-disabled', 'true')
  })
  it('keeps an over-limit draft and asks the existing provider for one durable toast/Bell receipt', async () => {
    vi.mocked(proactiveApi.update).mockRejectedValue(
      new ProactiveApiError(
        'PROACTIVE_PROMPT_TOO_LARGE',
        400,
        { reason: 'overLimit', field: 'wake_prompt', max_bytes: 32000, actual_bytes: 32004 },
        true
      )
    )
    mount()
    const prompt = await screen.findByLabelText('System prompt')
    fireEvent.change(prompt, { target: { value: 'Unsaved draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(transport.refreshNotifications).toHaveBeenCalledOnce())
    expect(screen.queryByText(/32004 UTF-8 bytes/)).not.toBeInTheDocument()
    expect(prompt).toHaveValue('Unsaved draft')
    expect(transport.refreshNotifications).toHaveBeenCalledOnce()
    expect(transport.failed).not.toHaveBeenCalled()
    expect(transport.saved).not.toHaveBeenCalled()
  })
  it('uses a localized fallback toast when no durable delivery receipt exists', async () => {
    vi.mocked(proactiveApi.update).mockRejectedValue(new ProactiveApiError('FORBIDDEN', 403))
    mount()
    const prompt = await screen.findByLabelText('System prompt')
    fireEvent.change(prompt, { target: { value: 'Unsaved draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(transport.failed).toHaveBeenCalledOnce())
    expect(transport.failed).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining('do not have permission'),
      })
    )
    expect(prompt).toHaveValue('Unsaved draft')
    expect(transport.refreshNotifications).not.toHaveBeenCalled()
  })
  it('does not deliver a departed tenant save failure into the new scope', async () => {
    let reject!: (failure: unknown) => void
    vi.mocked(proactiveApi.update).mockImplementation(
      () =>
        new Promise((_, no) => {
          reject = no
        })
    )
    const client = mount()
    fireEvent.change(await screen.findByLabelText('System prompt'), { target: { value: 'Draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    transport.tenant = 'another-tenant'
    const changed = envelope()
    changed.config_revision = 3
    changed.settings.config_revision = 3
    await act(async () => {
      client.setQueryData(['proactive', 'tenant', 'owner'], changed)
    })
    await waitFor(() => expect(proactiveApi.get).toHaveBeenCalledTimes(2))
    await act(async () => {
      reject(new ProactiveApiError('PROACTIVE_STALE_REVISION', 409, { reason: 'conflict' }, true))
    })
    expect(transport.refreshNotifications).not.toHaveBeenCalled()
    expect(transport.failed).not.toHaveBeenCalled()
  })
  it('reflects all four feed flags, changes only one draft flag, and preserves it after a failed save', async () => {
    const initial = envelope()
    initial.settings.delta_sources = { mail: true, tasks: false, knowledge: true, activity: false }
    const original = structuredClone(initial)
    vi.mocked(proactiveApi.get).mockResolvedValue(initial)
    vi.mocked(proactiveApi.update).mockRejectedValue(
      new ProactiveApiError('PROACTIVE_STALE_REVISION', 409)
    )
    mount()
    const mail = await screen.findByRole('checkbox', { name: 'Mail' })
    const tasks = screen.getByRole('checkbox', { name: 'Tasks' })
    const knowledge = screen.getByRole('checkbox', { name: 'Knowledge' })
    const activity = screen.getByRole('checkbox', { name: 'Other chats' })
    expect(mail).toBeChecked()
    expect(tasks).not.toBeChecked()
    expect(knowledge).toBeChecked()
    expect(activity).not.toBeChecked()
    fireEvent.click(tasks)
    expect(tasks).toBeChecked()
    expect(mail).toBeChecked()
    expect(knowledge).toBeChecked()
    expect(activity).not.toBeChecked()
    expect(proactiveApi.update).not.toHaveBeenCalled()
    expect(initial).toEqual(original)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(transport.failed).toHaveBeenCalled())
    expect(proactiveApi.update).toHaveBeenCalledWith(
      2,
      expect.objectContaining({
        delta_sources: { mail: true, tasks: true, knowledge: true, activity: false },
      })
    )
    expect(tasks).toBeChecked()
    expect(activity).not.toBeChecked()
    expect(initial).toEqual(original)
    expect(screen.queryByText(/not yet available as automatic changes/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Coverage details' }))
    for (const source of ['mail', 'tasks', 'knowledge', 'activity'] as const) {
      expect(screen.getByText(messages.proactive[`${source}Coverage`])).toBeVisible()
    }
  })
  it('sends only editable configuration with numeric revision and preserves text on a conflict', async () => {
    const next = envelope()
    next.config_revision = 3
    next.settings.config_revision = 3
    vi.mocked(proactiveApi.update)
      .mockRejectedValueOnce(new ProactiveApiError('PROACTIVE_STALE_REVISION', 409))
      .mockResolvedValueOnce(next)
    vi.mocked(proactiveApi.get).mockResolvedValueOnce(envelope()).mockResolvedValue(next)
    const client = mount()
    const prompt = await screen.findByLabelText('System prompt')
    fireEvent.change(prompt, { target: { value: 'Unsaved owner identity' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(transport.failed).toHaveBeenCalled())
    expect(transport.saved).not.toHaveBeenCalled()
    expect(prompt).toHaveValue('Unsaved owner identity')
    expect(proactiveApi.update).toHaveBeenCalledWith(
      2,
      expect.objectContaining({ system_prompt: 'Unsaved owner identity' })
    )
    expect(vi.mocked(proactiveApi.update).mock.calls[0][1]).not.toHaveProperty('thread_id')
    expect(screen.queryByRole('button', { name: 'Load latest revision' })).not.toBeInTheDocument()
    // The newest revision is taken over automatically; the unsaved draft stays.
    await waitFor(() => expect(transport.failed).toHaveBeenCalledWith(expect.objectContaining({ description: messages.proactive.conflictReloaded })))
    expect(prompt).toHaveValue('Unsaved owner identity')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(proactiveApi.update).toHaveBeenLastCalledWith(
        3,
        expect.objectContaining({ system_prompt: 'Unsaved owner identity' })
      )
    )
    client.clear()
  })
  it('immediately toggles automation both ways without saving dirty prompt or tool edits', async () => {
    const enabled = envelope()
    enabled.settings.enabled = true
    enabled.config_revision = 3
    const paused = envelope()
    paused.config_revision = 4
    vi.mocked(proactiveApi.update).mockResolvedValueOnce(enabled).mockResolvedValueOnce(paused)
    vi.mocked(proactiveApi.pause).mockResolvedValue(paused)
    mount()
    const prompt = await screen.findByLabelText('System prompt')
    fireEvent.change(prompt, { target: { value: 'Keep this unsaved identity' } })
    fireEvent.click(screen.getByText(messages.proactive.advancedTools))
    const tool = screen.getByRole('checkbox', { name: messages.proactive.tools.task_create.label, exact: true })
    fireEvent.click(tool)
    fireEvent.click(screen.getByRole('button', { name: 'Activate' }))
    await waitFor(() => expect(proactiveApi.update).toHaveBeenCalledWith(2, { enabled: true }))
    await screen.findByRole('button', { name: 'Pause', pressed: true })
    expect(prompt).toHaveValue('Keep this unsaved identity')
    expect(tool).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() => expect(proactiveApi.pause).toHaveBeenCalledWith(3))
    await screen.findByRole('button', { name: 'Activate', pressed: false })
    expect(prompt).toHaveValue('Keep this unsaved identity')
    expect(tool).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(proactiveApi.update).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(proactiveApi.update).toHaveBeenLastCalledWith(
        4,
        expect.objectContaining({
          system_prompt: 'Keep this unsaved identity',
          tool_denylist: ['task_create'],
        })
      )
    )
    expect(vi.mocked(proactiveApi.update).mock.calls[1][1]).not.toHaveProperty('enabled')
  })
  it.each(['queued', 'already_running', 'disabled'] as const)(
    'acknowledges the %s wake receipt through one global toast without a chat-shrinking success band',
    async (status) => {
      const data = envelope()
      data.settings.enabled = true
      vi.mocked(proactiveApi.get).mockResolvedValue(data)
      vi.mocked(proactiveApi.wake).mockResolvedValue({ status, wake_id: 'wake' })
      mount()
      await screen.findByTestId('real-chat-slot')
      const chat = screen.getByRole('main', { name: 'Proactive chat' })
      const parent = chat.parentElement
      fireEvent.click(screen.getByRole('button', { name: 'Wake' }))
      await waitFor(() => expect(transport.saved).toHaveBeenCalledTimes(1))
      expect(transport.saved).toHaveBeenCalledWith({ title: messages.proactive[status] })
      expect(screen.queryByText(messages.proactive[status])).not.toBeInTheDocument()
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(chat.parentElement).toBe(parent)
      expect(screen.getByTestId('real-chat-slot')).toBeInTheDocument()
    }
  )

  it('keeps five header actions and retries wake with the same idempotency key', async () => {
    const data = envelope()
    data.settings.enabled = true
    const active = { ...data, session: { ...data.session, active_run_id: 'run' } }
    vi.mocked(proactiveApi.get).mockResolvedValueOnce(data).mockResolvedValue(active)
    vi.mocked(proactiveApi.wake)
      .mockRejectedValueOnce(new Error('Network'))
      .mockResolvedValueOnce({ status: 'already_running', wake_id: 'wake' })
    transport.cancel.mockResolvedValue({ cancelled: true })
    mount()
    await screen.findByTestId('real-chat-slot')
    fireEvent.click(screen.getByRole('button', { name: 'Wake' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Wake' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Wake' }))
    await waitFor(() =>
      expect(transport.saved).toHaveBeenCalledWith({ title: messages.proactive.already_running })
    )
    expect(screen.queryByText(messages.proactive.already_running)).not.toBeInTheDocument()
    expect(proactiveApi.wake).toHaveBeenCalledTimes(2)
    expect(vi.mocked(proactiveApi.wake).mock.calls[0][0]).toBe(
      vi.mocked(proactiveApi.wake).mock.calls[1][0]
    )
    expect(screen.getByRole('button', { name: 'Wake' })).toBeDisabled()
    expect(screen.getByText('Automation: On · Running now')).toBeInTheDocument()
    expect(within(screen.getByRole('banner')).getAllByRole('button')).toHaveLength(5)
    expect(screen.getByRole('button', { name: 'Stop run' })).toBeEnabled()
    expect(transport.cancel).not.toHaveBeenCalled()
    expect(proactiveApi.pause).not.toHaveBeenCalled()
  })
  it('stops only the bound active run through the existing cancellation route', async () => {
    const active = envelope()
    active.session.active_run_id = 'active-run'
    vi.mocked(proactiveApi.get).mockResolvedValueOnce(active).mockResolvedValue(envelope())
    transport.cancel.mockResolvedValue({ cancelled: true })
    mount()
    const stop = await screen.findByRole('button', { name: 'Stop run' })
    expect(stop).toBeEnabled()
    fireEvent.click(stop)
    await waitFor(() => expect(transport.cancel).toHaveBeenCalledWith('fixed-thread'))
    expect(transport.saved).toHaveBeenCalledWith({ title: messages.proactive.stopped })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop run' })).toBeDisabled())
    expect(proactiveApi.pause).not.toHaveBeenCalled()
  })

  it('shows the bound chat from setup, blocks sending until saved readiness, and reports save errors outside content', async () => {
    const data = envelope()
    data.needs_setup = true
    data.settings.system_prompt = ''
    vi.mocked(proactiveApi.get).mockResolvedValue(data)
    vi.mocked(proactiveApi.update)
      .mockRejectedValueOnce(new ProactiveApiError('PROACTIVE_NEEDS_SETUP', 400))
      .mockResolvedValueOnce(envelope())
    mount()
    await screen.findByText('Your Proactive chat')
    expect(screen.getByTestId('real-chat-slot')).toBeInTheDocument()
    expect(transport.chat).toHaveBeenCalledWith(
      expect.objectContaining({ fixedThreadId: 'fixed-thread', proactiveSendDisabled: true })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Activate' }))
    await waitFor(() => expect(transport.failed).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: 'Activate' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Set system prompt' }))
    const prompt = screen.getByLabelText('System prompt')
    expect(prompt).toHaveFocus()
    expect(screen.queryByText('Save your system prompt first, then turn automation on.')).not.toBeInTheDocument()
    fireEvent.change(prompt, { target: { value: 'Saved identity' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(transport.chat).toHaveBeenCalledWith(
        expect.objectContaining({ fixedThreadId: 'fixed-thread', proactiveSendDisabled: false })
      )
    )
    expect(screen.queryByRole('button', { name: 'Set system prompt' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByText(messages.proactive.historyAndDetails))
    await waitFor(() => expect(proactiveApi.history).toHaveBeenCalledOnce())
  })
  it('confirms reset once, pauses then stops only an active run, and applies the fresh binding without losing a dirty draft', async () => {
    const active = envelope()
    active.settings.enabled = true
    active.session.active_run_id = 'active-run'
    const paused = structuredClone(active)
    paused.settings.enabled = false
    paused.config_revision = 3
    const idle = structuredClone(paused)
    idle.session.active_run_id = null
    const reset = structuredClone(idle)
    reset.config_revision = 4
    reset.settings.thread_id = 'fresh-thread'
    reset.settings.session_id = 'fresh-session'
    reset.session.id = 'fresh-session'
    vi.mocked(proactiveApi.get).mockResolvedValueOnce(active).mockResolvedValue(idle)
    vi.mocked(proactiveApi.pause).mockResolvedValue(paused)
    vi.mocked(proactiveApi.reset).mockResolvedValue(reset)
    transport.cancel.mockResolvedValue({ cancelled: true })
    mount()
    const prompt = await screen.findByLabelText('System prompt')
    fireEvent.change(prompt, { target: { value: 'Unsaved owner instructions' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reset history' }))
    let dialog = screen.getByRole('alertdialog', { name: 'Reset history' })
    expect(within(dialog).getByText(/Unsaved settings remain in your draft/)).toBeVisible()
    expect(proactiveApi.pause).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(proactiveApi.reset).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Reset history' }))
    dialog = screen.getByRole('alertdialog', { name: 'Reset history' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset history' }))
    await waitFor(() => expect(proactiveApi.reset).toHaveBeenCalledWith(3))
    expect(proactiveApi.pause).toHaveBeenCalledWith(2)
    expect(transport.cancel).toHaveBeenCalledWith('fixed-thread')
    expect(vi.mocked(proactiveApi.pause).mock.invocationCallOrder[0]).toBeLessThan(
      transport.cancel.mock.invocationCallOrder[0]
    )
    expect(transport.cancel.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(proactiveApi.reset).mock.invocationCallOrder[0]
    )
    await waitFor(() =>
      expect(transport.chat).toHaveBeenLastCalledWith(
        expect.objectContaining({ fixedThreadId: 'fresh-thread' })
      )
    )
    expect(prompt).toHaveValue('Unsaved owner instructions')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(transport.saved).toHaveBeenCalledTimes(1)
    expect(transport.saved).toHaveBeenCalledWith({ title: 'Session reset' })
  })

  it.each(['active', 'queued'] as const)(
    'keeps %s work intact when reset cannot proceed, with no automatic reset or queue cancellation',
    async (kind) => {
      const current = envelope()
      if (kind === 'active') current.session.active_run_id = 'active-run'
      const paused = structuredClone(current)
      paused.config_revision = 3
      vi.mocked(proactiveApi.get).mockResolvedValue(current)
      vi.mocked(proactiveApi.pause).mockResolvedValue(paused)
      transport.cancel.mockResolvedValue({ cancelled: true })
      vi.mocked(proactiveApi.reset).mockRejectedValue(
        new ProactiveApiError('PROACTIVE_RESET_BUSY', 409)
      )
      mount()
      await screen.findByTestId('real-chat-slot')
      fireEvent.click(screen.getByRole('button', { name: 'Reset history' }))
      fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reset history' })
      )
      await screen.findByText(/Your conversation and inputs are retained/)
      if (kind === 'active') {
        expect(transport.cancel).toHaveBeenCalledTimes(1)
        expect(proactiveApi.reset).not.toHaveBeenCalled()
      } else {
        expect(transport.cancel).not.toHaveBeenCalled()
        expect(proactiveApi.reset).toHaveBeenCalledTimes(1)
      }
      expect(transport.saved).not.toHaveBeenCalled()
    }
  )

  it.each([new Error('Receipt lost'), new ProactiveApiError('PROACTIVE_UNAVAILABLE', 502)])(
    'does not repeat reset after an uncertain receipt (%s)',
    async (cause) => {
      const paused = envelope()
      paused.config_revision = 3
      vi.mocked(proactiveApi.pause).mockResolvedValue(paused)
      vi.mocked(proactiveApi.reset).mockRejectedValue(cause)
      mount()
      await screen.findByTestId('real-chat-slot')
      fireEvent.click(screen.getByRole('button', { name: 'Reset history' }))
      const dialog = screen.getByRole('alertdialog')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Reset history' }))
      await within(dialog).findByText(/This action will not be repeated automatically/)
      const confirm = within(dialog).getByRole('button', { name: 'Reset history' })
      expect(confirm).toBeDisabled()
      fireEvent.click(confirm)
      fireEvent.click(within(dialog).getByRole('button', { name: 'Load latest revision' }))
      expect(proactiveApi.reset).toHaveBeenCalledTimes(1)
      expect(transport.cancel).not.toHaveBeenCalled()
      expect(transport.saved).not.toHaveBeenCalled()
    }
  )

  it.each(['owner', 'tenant', 'session'] as const)(
    'stops the confirmed workflow when the %s changes while Pause is in flight',
    async (change) => {
      const current = envelope()
      current.session.active_run_id = 'active-run'
      let release!: (value: ProactiveEnvelope) => void
      vi.mocked(proactiveApi.pause).mockReturnValue(
        new Promise((resolve) => {
          release = resolve
        })
      )
      const client = mount()
      await screen.findByTestId('real-chat-slot')
      fireEvent.click(screen.getByRole('button', { name: 'Reset history' }))
      fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reset history' })
      )
      await waitFor(() => expect(proactiveApi.pause).toHaveBeenCalledTimes(1))
      const replacement = envelope()
      replacement.settings.session_id = 'another-session'
      replacement.settings.thread_id = 'another-thread'
      vi.mocked(proactiveApi.get).mockResolvedValue(replacement)
      if (change === 'owner') transport.owner = 'another-owner'
      if (change === 'tenant') transport.tenant = 'another-tenant'
      await act(async () => {
        client.setQueryData(['proactive', 'tenant', 'owner'], replacement)
      })
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
      await act(async () => {
        release(current)
      })
      expect(transport.cancel).not.toHaveBeenCalled()
      expect(proactiveApi.reset).not.toHaveBeenCalled()
      expect(transport.saved).not.toHaveBeenCalled()
      client.clear()
    }
  )
  it('does not reset a replacement binding after the existing Stop request settles', async () => {
    const active = envelope()
    active.session.active_run_id = 'active-run'
    const paused = structuredClone(active)
    paused.config_revision = 3
    vi.mocked(proactiveApi.get).mockResolvedValue(active)
    vi.mocked(proactiveApi.pause).mockResolvedValue(paused)
    let release!: (value: { cancelled: boolean }) => void
    transport.cancel.mockReturnValue(
      new Promise((resolve) => {
        release = resolve
      })
    )
    const client = mount()
    await screen.findByTestId('real-chat-slot')
    fireEvent.click(screen.getByRole('button', { name: 'Reset history' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reset history' })
    )
    await waitFor(() => expect(transport.cancel).toHaveBeenCalledTimes(1))
    const replacement = envelope()
    replacement.settings.thread_id = 'replacement-thread'
    replacement.settings.session_id = 'replacement-session'
    await act(async () => {
      client.setQueryData(['proactive', 'tenant', 'owner'], replacement)
    })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await act(async () => {
      release({ cancelled: true })
    })
    expect(proactiveApi.reset).not.toHaveBeenCalled()
    expect(transport.saved).not.toHaveBeenCalled()
    client.clear()
  })

  it('surfaces a reset CAS conflict without posting again or claiming success', async () => {
    const paused = envelope()
    paused.config_revision = 3
    vi.mocked(proactiveApi.pause).mockResolvedValue(paused)
    vi.mocked(proactiveApi.reset).mockRejectedValue(
      new ProactiveApiError('PROACTIVE_STALE_REVISION', 409)
    )
    mount()
    await screen.findByTestId('real-chat-slot')
    fireEvent.click(screen.getByRole('button', { name: 'Reset history' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Reset history' })
    )
    await screen.findByText(/Settings changed elsewhere/)
    expect(proactiveApi.reset).toHaveBeenCalledTimes(1)
    expect(transport.cancel).not.toHaveBeenCalled()
    expect(transport.saved).not.toHaveBeenCalled()
  })

  it('keeps the disabled Reset reason available by focus while another settings action is in flight', async () => {
    let release!: (value: ProactiveEnvelope) => void
    vi.mocked(proactiveApi.update).mockReturnValue(
      new Promise((resolve) => {
        release = resolve
      })
    )
    mount()
    const prompt = await screen.findByLabelText('System prompt')
    fireEvent.change(prompt, { target: { value: 'Edited prompt' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const reset = screen.getByRole('button', { name: 'Reset history' })
    expect(reset).toBeDisabled()
    fireEvent.focus(reset.parentElement!)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Action in progress.')
    fireEvent.blur(reset.parentElement!)
    await act(async () => {
      release(envelope())
    })
    expect(proactiveApi.reset).not.toHaveBeenCalled()
  })
})
