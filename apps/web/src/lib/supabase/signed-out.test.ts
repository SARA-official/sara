import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const clearReads = vi.hoisted(() => vi.fn(async () => undefined))
const discard = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/activity', () => ({ discardActivityEvents: discard }))
vi.mock('@/lib/persisted-query-cache', () => ({ clearPersistedQueriesOutsideScope: clearReads }))

import { mobileComposerDraftStorageKey } from '@/features/chat/model/composer-drafts'
import { automationDraftKey } from '@/lib/unsent-drafts'

import { leaveRestoredPageWhenSignedOut, leaveSignedOut, noteSignOutHere } from './signed-out'

const PERSON = '11111111-1111-4111-8111-111111111111'
const drafts = [mobileComposerDraftStorageKey(PERSON, 'workspace')!, automationDraftKey(PERSON, 'automation')]

const replace = vi.fn()
const at = (pathname: string) => vi.stubGlobal('location', { pathname, replace })

beforeEach(() => {
  localStorage.setItem('theme', 'dark')
  localStorage.setItem('sara.today.last.v1.person.tenant', 'mail subjects')
  localStorage.setItem('emails-v2:list-cache:v1', 'mail subjects')
  localStorage.setItem('emails-v2:list-pane-width', '420')
  sessionStorage.setItem('sara.chat-snapshot:v1:t:u:c', 'messages')
})
afterEach(() => { vi.unstubAllGlobals(); replace.mockClear(); clearReads.mockClear(); discard.mockClear(); localStorage.clear(); sessionStorage.clear() })

it('drops what is stored of the person, keeps the look, and loads the sign-in page anew', async () => {
  at('/today')
  await leaveSignedOut()
  expect(Object.keys(localStorage).sort()).toEqual(['emails-v2:list-pane-width', 'theme'])
  expect(sessionStorage).toHaveLength(0)
  expect(clearReads).toHaveBeenCalledWith(null)
  expect(discard).toHaveBeenCalledOnce()
  expect(replace).toHaveBeenCalledWith('/login')
})

it.each(['/login', '/reset-password', '/welcome'])('stays on %s', async (pathname) => {
  at(pathname)
  await leaveSignedOut()
  expect(sessionStorage).toHaveLength(0)
  expect(replace).not.toHaveBeenCalled()
})

it('leaves a page that "back" restored after signing out', async () => {
  at('/contacts')
  leaveRestoredPageWhenSignedOut({ persisted: false } as PageTransitionEvent)
  expect(clearReads).not.toHaveBeenCalled()
  leaveRestoredPageWhenSignedOut({ persisted: true } as PageTransitionEvent)
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/login'))
})

it('keeps unsent drafts when the session ended elsewhere or was not renewed', async () => {
  at('/chat')
  for (const key of drafts) localStorage.setItem(key, 'half a sentence')
  await leaveSignedOut()
  expect(drafts.map((key) => localStorage.getItem(key))).toEqual(['half a sentence', 'half a sentence'])
  expect(localStorage.getItem('sara.today.last.v1.person.tenant')).toBeNull()
})

it('drops them when somebody signs out here, but not after an attempt that failed', async () => {
  at('/chat')
  for (const key of drafts) localStorage.setItem(key, 'half a sentence')
  noteSignOutHere(true)
  noteSignOutHere(false)
  await leaveSignedOut()
  expect(localStorage.getItem(drafts[0]!)).toBe('half a sentence')
  noteSignOutHere(true)
  await leaveSignedOut()
  expect(drafts.map((key) => localStorage.getItem(key))).toEqual([null, null])
})
