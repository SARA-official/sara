import type { ComponentProps } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'
import { ApiKeyCard } from './ApiKeyCard'

const authFetch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth-utils', () => ({ authFetch }))
type Key = ComponentProps<typeof ApiKeyCard>['apiKey']
type Model = NonNullable<Key['model_capabilities']>['models'][number]
const DATE = '2026-10-20T09:12:00.000Z'
const KEY_A = '11111111-1111-4111-8111-111111111111'
const KEY_B = '22222222-2222-4222-8222-222222222222'
const facts = (): Model['capabilities'] => ({
  sees_images: { value: true, source: 'api', observedAt: DATE },
  tools: { value: false, source: 'docs', observedAt: DATE },
  context_window: { value: 123456, source: 'probe', observedAt: DATE },
  thinking: { value: 'unknown', source: null, observedAt: null },
})
function key(id = KEY_A, models: Model[] = [{ model: 'fictional-model-a', capabilities: facts() }]): Key {
  return { id, provider_type: 'openai', provider_name: `fictional-${id}`, key_last_four: '1234',
    is_active: true, last_used_at: null, created_at: DATE, masked_key: '••••1234', base_url: null,
    model_capabilities: { state: 'stored_observations', models } }
}
function show(keys: Key[], locale: 'de' | 'en' = 'en') {
  const onDelete = vi.fn()
  render(<NextIntlClientProvider locale={locale} timeZone="UTC" now={new Date(DATE)}
    messages={{ settings: locale === 'de' ? deSettings : enSettings }}>
    {keys.map(apiKey => <section key={apiKey.id} aria-label={apiKey.id}>
      <ApiKeyCard apiKey={apiKey} providerName={`Provider ${apiKey.id}`} hiddenChatModels={[]} onHiddenChatModelsChange={vi.fn()} onDelete={onDelete} />
    </section>)}
  </NextIntlClientProvider>)
  return { onDelete }
}
async function open(id = KEY_A) {
  const section = screen.getByRole('region', { name: id })
  const trigger = section.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  await act(async () => { fireEvent.click(trigger) })
  return section
}
function cells(section: HTMLElement, model = 'fictional-model-a') {
  const row = within(section).getByRole('rowheader', { name: model }).closest('tr')!
  return within(row).getAllByRole('cell')
}
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})
beforeEach(() => { authFetch.mockReset() })

describe('ApiKeyCard model capability observations', () => {
  it.each(['de', 'en'] as const)('renders actual %s values, sources and dates, keeping unknown distinct from false', async locale => {
    show([key()], locale)
    const value = cells(await open())
    const labels = locale === 'de' ? { yes: 'Ja', no: 'Nein', unknown: 'Unbekannt', api: 'Anbieter-API', docs: 'Dokumentation', probe: 'Probe', context: '123.456' }
      : { yes: 'Yes', no: 'No', unknown: 'Unknown', api: 'Provider API', docs: 'Documentation', probe: 'Probe', context: '123,456' }
    expect(within(value[0]).getByText(labels.yes, { exact: true })).toBeInTheDocument()
    expect(value[0]).toHaveTextContent(labels.api)
    expect(within(value[1]).getByText(labels.no, { exact: true })).toBeInTheDocument()
    expect(value[1]).toHaveTextContent(labels.docs)
    expect(value[2]).toHaveTextContent(labels.context)
    expect(value[2]).toHaveTextContent(labels.probe)
    for (const cell of value.slice(0, 3)) {
      expect(cell).toHaveTextContent('2026')
      expect(cell).toHaveTextContent('09:12:00')
      expect(cell).toHaveTextContent(locale === 'de' ? /20.*Okt/ : /Oct.*20/)
    }
    expect(within(value[3]).getByText(labels.unknown, { exact: true })).toBeInTheDocument()
    expect(within(value[3]).queryByText(labels.no, { exact: true })).not.toBeInTheDocument()
    expect(value[3]).not.toHaveTextContent('2026')
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('makes all 137 supplied rows reachable without provider fetches on mount or disclosure opening', async () => {
    const models = Array.from({ length: 137 }, (_, i) => ({ model: `fictional-model-${i}`, capabilities: facts() }))
    show([key(KEY_A, models)])
    await act(async () => {})
    expect(authFetch).not.toHaveBeenCalled()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    const section = await open()
    expect(within(section).getAllByRole('rowheader').map(row => row.textContent)).toEqual(models.map(model => model.model))
    expect(within(section).getAllByRole('row')).toHaveLength(138)
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('refreshes only the current credential and updates its cells while another card keeps stored facts', async () => {
    const updated = facts(); updated.sees_images = { value: false, source: 'probe', observedAt: '2026-10-21T09:12:00.000Z' }
    authFetch.mockResolvedValueOnce(jsonResponse({ data: [{ id: 'fictional-model-a', credential_id: KEY_A,
      model_capabilities: updated, discovery_errors: [] }] }))
    const { onDelete } = show([key(), key(KEY_B)])
    const first = await open(KEY_A), other = await open(KEY_B)
    fireEvent.click(within(first).getByRole('button', { name: 'Refresh models' }))
    await waitFor(() => expect(within(cells(first)[0]).getByText('No', { exact: true })).toBeInTheDocument())
    expect(authFetch).toHaveBeenCalledTimes(1)
    const url = new URL(authFetch.mock.calls[0][0], 'http://localhost')
    expect(url.pathname).toBe('/api/user/available-models')
    expect(Object.fromEntries(url.searchParams)).toEqual({ refresh: 'true', credential_id: KEY_A })
    expect(url.toString()).not.toContain(KEY_B)
    expect(cells(first)[0]).toHaveTextContent('Probe')
    expect(cells(first)[0]).toHaveTextContent(/Oct.*21/)
    expect(within(cells(other)[0]).getByText('Yes', { exact: true })).toBeInTheDocument()
    expect(cells(other)[0]).toHaveTextContent('Provider API')
    expect(cells(other)[0]).toHaveTextContent(/Oct.*20/)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('keeps stored facts visible when refreshing returns an HTTP error', async () => {
    authFetch.mockResolvedValueOnce(jsonResponse({ error: 'Provider unavailable' }, 503))
    show([key()]); const section = await open()
    fireEvent.click(within(section).getByRole('button', { name: 'Refresh models' }))
    expect(await within(section).findByRole('alert')).toHaveTextContent('Previous observations remain visible.')
    expect(within(cells(section)[0]).getByText('Yes', { exact: true })).toBeInTheDocument()
    expect(cells(section)[0]).toHaveTextContent('Provider API')
    expect(cells(section)[0]).toHaveTextContent(/Oct.*20/)
  })

  it('refuses another credential response instead of replacing the current card facts', async () => {
    authFetch.mockResolvedValueOnce(jsonResponse({ data: [{ id: 'foreign-model', credential_id: KEY_B,
      model_capabilities: facts() }] }))
    show([key()]); const section = await open()
    fireEvent.click(within(section).getByRole('button', { name: 'Refresh models' }))
    expect(await within(section).findByRole('alert')).toBeInTheDocument()
    expect(within(section).queryByRole('rowheader', { name: 'foreign-model' })).not.toBeInTheDocument()
    expect(within(cells(section)[0]).getByText('Yes', { exact: true })).toBeInTheDocument()
  })
})
