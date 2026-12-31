import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2Detail, ContactsV2DetailRead } from '@/lib/api/contacts'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}))

const nav = vi.hoisted(() => ({
  search: '',
  replace: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  usePathname: () => '/contacts/00000000-0000-4000-8000-000000000001',
  useSearchParams: () => new URLSearchParams(nav.search),
}))

const capability = vi.hoisted(() => ({ data: undefined as unknown }))
vi.mock('@/lib/queries/outbound', () => ({
  useOutboundCapabilities: () => ({ data: capability.data }),
}))

vi.mock('@/features/communication/compose/composer-flags', () => ({ USE_DRAWER_COMPOSER: false }))

const composer = vi.hoisted(() => ({ props: null as null | Record<string, any> }))
vi.mock('@/features/communication/compose/Composer', () => ({
  Composer: (props: Record<string, any>) => {
    composer.props = props
    return <div data-testid="composer">{props.draftId ?? 'new'}</div>
  },
}))

import {
  ContactComposeEntry,
  composeHref,
  readComposeParam,
  requestContactCompose,
} from './ContactComposeEntry'

const contactId = '00000000-0000-4000-8000-000000000001'
const draftId = '00000000-0000-4000-8000-0000000000d1'

const detail = {
  id: contactId,
  display_name: 'Jane Example',
  channels: [
    {
      id: 'c1',
      type: 'email',
      value: 'jane@example.test',
      normalized_value: 'jane@example.test',
      primary: true,
      ambiguous: false,
    },
  ],
  lifecycle: { state: 'active', deleted_at: null, deleted_by: null, purge_at: null },
  capability: {
    read: true,
    write: true,
    manage: false,
    reason_code: null,
    binding_state: 'ready',
    action_types: [],
  },
} as unknown as ContactsV2Detail
const read = { data: detail } as unknown as ContactsV2DetailRead

function renderEntry() {
  return render(
    <ContactComposeEntry
      read={read}
      ownsUrl
      renderTrigger={({ open, disabled, reason, sendHint }) => (
        <button type="button" disabled={disabled} title={reason ?? sendHint ?? ''} onClick={open}>
          send-email
        </button>
      )}
    />
  )
}

/** Next applies `router.replace` to the URL; the test does the same. */
function follow() {
  const href = String(nav.replace.mock.calls.at(-1)?.[0] ?? '')
  nav.search = href.includes('?') ? href.slice(href.indexOf('?') + 1) : ''
  window.history.replaceState({}, '', href || '/')
}

function entry() {
  return (
    <ContactComposeEntry
      read={read}
      ownsUrl
      renderTrigger={({ open }) => (
        <button type="button" onClick={open}>
          send-email
        </button>
      )}
    />
  )
}

describe('compose entry and the ?compose URL', () => {
  beforeEach(() => {
    nav.search = 'tab=communication'
    nav.replace.mockReset()
    composer.props = null
    capability.data = {
      can_compose: true,
      compose_reason_code: null,
      can_send: true,
      send_reason_code: null,
    }
    window.history.replaceState({}, '', `/contacts/${contactId}?tab=communication`)
  })

  it('reads ?compose=new and ?compose=<draftId>; anything else keeps the composer closed', () => {
    expect(readComposeParam('new')).toEqual({ open: true, draftId: null })
    expect(readComposeParam(draftId.toUpperCase())).toEqual({ open: true, draftId })
    expect(readComposeParam('drop table')).toEqual({ open: false })
    expect(readComposeParam(null)).toEqual({ open: false })
    expect(composeHref('/contacts/x', '?tab=data&compose=new', null)).toBe('/contacts/x?tab=data')
    expect(composeHref('/contacts/x', 'tab=data', draftId)).toBe(
      `/contacts/x?tab=data&compose=${draftId}`
    )
  })

  it('opens from the URL, so reload and back/forward reopen the same draft', () => {
    nav.search = `tab=communication&compose=${draftId}`
    renderEntry()
    expect(screen.getByTestId('composer')).toHaveTextContent(draftId)
    expect(composer.props?.draftId).toBe(draftId)
  })

  it('writes the draft into the URL with replace, keeps other parameters, and clears it on close', () => {
    const view = render(entry())
    fireEvent.click(screen.getByRole('button', { name: 'send-email' }))
    expect(nav.replace).toHaveBeenLastCalledWith(
      `/contacts/${contactId}?tab=communication&compose=new`,
      { scroll: false }
    )
    follow()
    view.rerender(entry())
    expect(composer.props?.draftId).toBeNull()
    act(() => composer.props?.onDraftChange(draftId))
    expect(nav.replace).toHaveBeenLastCalledWith(
      `/contacts/${contactId}?tab=communication&compose=${draftId}`,
      { scroll: false }
    )
    follow()
    view.rerender(entry())
    expect(composer.props?.draftId).toBe(draftId)
    act(() => composer.props?.onOpenChange(false))
    expect(nav.replace).toHaveBeenLastCalledWith(`/contacts/${contactId}?tab=communication`, {
      scroll: false,
    })
    follow()
    view.rerender(entry())
    expect(screen.queryByTestId('composer')).not.toBeInTheDocument()
  })

  it('opens a reply requested elsewhere on the page and keeps it while the URL catches up', () => {
    const view = renderEntry()
    let opened = false
    act(() => {
      opened = requestContactCompose({
        contactId: contactId.toUpperCase(),
        reply: {
          messageId: 'm1',
          threadId: 't1',
          subject: 'Offer',
          to: ['jane@example.test'],
          accountId: 'a1',
        },
      })
    })
    expect(opened).toBe(true)
    expect(nav.replace).toHaveBeenLastCalledWith(
      `/contacts/${contactId}?tab=communication&compose=new`,
      { scroll: false }
    )
    follow()
    view.rerender(entry())
    expect(composer.props?.reply).toMatchObject({ messageId: 'm1', accountId: 'a1' })
    expect(requestContactCompose({ contactId: '00000000-0000-4000-8000-000000000999' })).toBe(false)
  })

  it('opens a send on its delivery state from its draft', () => {
    const view = renderEntry()
    act(() => {
      requestContactCompose({ contactId, draftId, send: { id: 'send-1', state: 'failed' } })
    })
    follow()
    view.rerender(entry())
    expect(composer.props).toMatchObject({ draftId, send: { id: 'send-1', state: 'failed' } })
  })

  it('has no owner once unmounted, so a request says it could not open', () => {
    const view = renderEntry()
    view.unmount()
    expect(requestContactCompose({ contactId })).toBe(false)
  })

  it('takes the button state from Core: its reason when composing is off, a hint when only sending is', () => {
    capability.data = {
      can_compose: false,
      compose_reason_code: 'contact_in_trash',
      can_send: false,
      send_reason_code: 'contact_in_trash',
    }
    const view = renderEntry()
    const button = screen.getByRole('button', { name: 'send-email' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', 'compose.composeReason.contact_in_trash')
    view.unmount()
    capability.data = {
      can_compose: true,
      compose_reason_code: null,
      can_send: false,
      send_reason_code: 'no_sender_account',
    }
    renderEntry()
    const enabled = screen.getByRole('button', { name: 'send-email' })
    expect(enabled).toBeEnabled()
    expect(enabled).toHaveAttribute('title', 'compose.sendReason.no_sender_account')
  })
})
