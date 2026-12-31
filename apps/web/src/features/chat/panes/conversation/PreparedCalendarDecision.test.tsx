import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { expect, it, vi } from 'vitest'
import type { PreparedApproval } from '@sara/contracts'
import chat from '../../../../../messages/en/chat.json'
import { PreparedApprovalContent } from './ChatUserApprovalBlock'

const decide = vi.hoisted(() => vi.fn())
vi.mock('@/lib/chat-queries', () => ({ postPreparedApprovalDecision: decide }))

const start = '2026-12-30T10:00:00Z'
function item(id: string, reminders: number, scope: 'series' | 'occurrence' = 'occurrence'): PreparedApproval['effects'][number] {
  const ref = 'calendar_event:' + id
  return {
    id, kind: 'calendar_silence', name: id, before: start, after: scope, updated_at: null,
    reason: 'Remove reminders only.', depends_on: [], source_refs: [ref], retained_refs: [], target_ref: ref,
    consequences: ['calendar_silence'], cost: 'calendar_provider',
    decision: { provider:'google', scope, reminders, participants:[], role:'invitee', organizer:'host@example.invalid',
      notifications:'none', original:start, actual:start, ends:'2026-12-30T11:30:00Z' },
    calendar: { target:{ title:id, calendar:'Office', account:'Work', date:start, recurrence:[], exceptions:[], timeZone:'Europe/Vienna' }, retained:[] },
  }
}

it('recounts popups as four choices become three, replaces incompatible scopes and sends the displayed selection once', async () => {
  const effects = [item('a',2),item('b',2),item('c',2),item('d',1),item('weekly',3,'series')]
  effects[0]!.conflicts = ['weekly']
  effects[4]!.conflicts = ['a']
  const revision = 'a'.repeat(64)
  const approval: PreparedApproval = {
    id:'approval',kind:'prepared',revision,state:'pending',effects,
    source:{run_id:'run',entry_ref:'question',entry_revision:revision},result:null,decided_by:null,decided_at:null,
  }
  decide.mockResolvedValue({ ...approval,state:'accepted',result:{decision:'accept',entries:effects.map(effect=>({
    effect_id:effect.id, state:['a','b','c'].includes(effect.id)?'verified':'declined', reason:null,
  }))} })
  const client = new QueryClient()
  render(<NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{chat,work:{box:{routineDraft:{cadence:{}}}}}}>
    <QueryClientProvider client={client}><PreparedApprovalContent approval={approval} /></QueryClientProvider>
  </NextIntlClientProvider>)
  const boxes = screen.getAllByRole('checkbox')
  expect(screen.getAllByText('Email reminders stay unchanged.')).toHaveLength(5)
  expect(boxes[0]).not.toBeChecked()
  expect(boxes[4]).not.toBeChecked()
  fireEvent.click(boxes[4]!)
  fireEvent.click(boxes[0]!)
  expect(boxes[4]).not.toBeChecked()
  expect(screen.getByRole('button',{name:'Turn off 7 Google popups on 4 items'})).toBeEnabled()
  fireEvent.click(boxes[3]!)
  fireEvent.click(screen.getByRole('button',{name:'Turn off 6 Google popups on 3 items'}))
  await waitFor(()=>expect(screen.getByText('3 verified · 0 outstanding')).toBeVisible())
  expect(decide).toHaveBeenCalledOnce()
  expect(decide).toHaveBeenCalledWith(client,'approval',{decision:'accept',revision,effect_ids:['a','b','c']})
  expect(screen.queryByRole('button',{name:/Turn off/})).not.toBeInTheDocument()
})

it('keeps the unsent clarification and each available original selectable when another scope is unavailable', () => {
  const hide = item('one', 0)
  hide.kind = 'calendar_hide'
  hide.decision!.role = 'local'
  hide.cost = 'internal'
  hide.consequences = ['calendar_hide']
  hide.conflicts = ['ask']
  const draft: PreparedApproval['effects'][number] = {
    id: 'ask', name: 'Weekly meeting', kind: 'email_draft', subject: 'Time', before: null, after: 'Which slot?',
    reason: 'Different times', reason_code: 'clarify_slots', target_ref: hide.target_ref, source_refs: hide.source_refs,
    retained_refs: [], depends_on: [], conflicts: ['one'], consequences: ['email_draft'], updated_at: null, cost: 'internal',
    draft: { sender: 'owner@example.invalid', recipient: 'host@example.invalid', subject: 'Time', body: 'Which slot?' },
  }
  const approval: PreparedApproval = {
    id: 'choices', kind: 'prepared', revision: 'd'.repeat(64), state: 'pending', effects: [draft, hide],
    calendar_choices: { unavailable: [{ kind: 'calendar_silence', target_ref: hide.target_ref, after: 'series' }] },
    source: { run_id: 'run', entry_ref: 'weekly', entry_revision: 'f'.repeat(64) },
    result: null, decided_by: null, decided_at: null,
  }
  render(<NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{chat,work:{box:{routineDraft:{cadence:{}}}}}}>
    <QueryClientProvider client={new QueryClient()}><PreparedApprovalContent approval={approval} /></QueryClientProvider>
  </NextIntlClientProvider>)
  const ask = screen.getByRole('checkbox', { name: /Save an unsent draft/ })
  const personal = screen.getByRole('checkbox', { name: /Hide in SARA/ })
  expect(ask).not.toBeChecked()
  expect(personal).not.toBeChecked()
  expect(screen.getByText(/Removal is unavailable/)).toBeVisible()
  expect(screen.getByText(/Unverified and unavailable.*Turn off my reminders/)).toBeVisible()
  fireEvent.click(ask)
  expect(ask).toBeChecked()
  fireEvent.click(personal)
  expect(ask).not.toBeChecked()
  expect(personal).toBeChecked()
})

it('resumes the claimed selection without reopening declined choices or replaying verified work', async () => {
  decide.mockClear()
  const revision = 'e'.repeat(64)
  const receipt: PreparedApproval = {
    id:'partial',kind:'prepared',revision,state:'accepted',effects:[item('a',1),item('b',2),item('c',1)],
    source:{run_id:'run',entry_ref:'question',entry_revision:revision},decided_by:'owner',decided_at:start,
    result:{decision:'accept',entries:[
      {effect_id:'a',state:'verified',reason:null},
      {effect_id:'b',state:'uncertain',reason:'DISPATCH_STARTED'},
      {effect_id:'c',state:'declined',reason:null},
    ]},
  }
  decide.mockResolvedValue({...receipt,result:{decision:'accept',entries:receipt.result!.entries.map(entry=>
    entry.effect_id==='b'?{...entry,state:'verified',reason:null}:entry)}})
  const client = new QueryClient()
  render(<NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{chat,work:{box:{routineDraft:{cadence:{}}}}}}>
    <QueryClientProvider client={client}><PreparedApprovalContent approval={receipt} /></QueryClientProvider>
  </NextIntlClientProvider>)
  expect(screen.getByText('1 verified · 1 outstanding')).toBeVisible()
  expect(screen.getByRole('link',{name:'Open original event'})).toHaveAttribute('href','/calendar?event=b')
  expect(screen.getByText(/Verified changes are never repeated/)).toBeVisible()
  expect(screen.getAllByRole('checkbox').every(box=>(box as HTMLInputElement).disabled)).toBe(true)
  fireEvent.click(screen.getByRole('button',{name:'Check results and continue approved changes'}))
  expect(decide).toHaveBeenCalledWith(client,'partial',{decision:'accept',revision,effect_ids:['a','b']})
  await waitFor(()=>expect(screen.getByText('2 verified · 0 outstanding')).toBeVisible())
  expect(screen.queryByText(/Verified changes are never repeated/)).not.toBeInTheDocument()
})

it('shows each guest-facing change before submitting the displayed revision once', async () => {
  decide.mockClear()
  const effect = item('meeting', 0)
  effect.kind = 'calendar_edit'
  effect.consequences = ['calendar_edit']
  effect.reason = 'google_guest'
  Object.assign(effect.decision!, {
    role: 'organizer', participants: ['guest@example.invalid'], notifications: 'possible',
    changes: [{ field: 'location', before: 'Old room', after: 'New room' },
      { field: 'description', before: 'Old description', after: null }],
  })
  const revision = 'e'.repeat(64)
  const approval: PreparedApproval = {
    id: 'guest', kind: 'prepared', revision, state: 'pending', effects: [effect],
    source: { run_id: 'run', entry_ref: 'call', entry_revision: revision }, result: null, decided_by: null, decided_at: null,
  }
  decide.mockResolvedValue({ ...approval, state: 'accepted', result: { decision: 'accept',
    entries: [{ effect_id: effect.id, state: 'verified', reason: null }] } })
  const client = new QueryClient()
  render(<NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{chat,work:{box:{routineDraft:{cadence:{}}}}}}>
    <QueryClientProvider client={client}><PreparedApprovalContent approval={approval} /></QueryClientProvider>
  </NextIntlClientProvider>)
  expect(screen.getByText('Location · Old room → New room')).toBeVisible()
  expect(screen.getByText('Description · Old description → Not set')).toBeVisible()
  expect(screen.getByText(/guest@example.invalid/)).toBeVisible()
  expect(decide).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Change meeting (1)' }))
  await waitFor(() => expect(screen.getByText('1 verified · 0 outstanding')).toBeVisible())
  expect(decide).toHaveBeenCalledOnce()
  expect(decide).toHaveBeenCalledWith(client, 'guest', { decision: 'accept', revision, effect_ids: ['meeting'] })
})
