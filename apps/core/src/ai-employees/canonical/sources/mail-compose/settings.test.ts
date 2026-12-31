import { beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ value: {} as any, revision: 6, audit: [] as any[] }))
vi.mock('../../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../../../services/TenantSettingsService', () => ({
  TenantSettingMutationError: class extends Error {
    constructor(message: string, readonly code: string) { super(message) }
  },
  TenantSettingsService: class {
    async getSettingRecord() { return { value: state.value, revision: state.revision } }
    async upsertSetting(input: any) {
      state.audit.push({ ...input, before: structuredClone(state.value) })
      state.value = structuredClone(input.value)
      state.revision++
      return state.value
    }
  },
}))
import { loadChatMailWritingContext, loadMailComposeSettings, updateMailComposeSettings, mailComposePreviewSchema } from './settings'

const recipient = 'recipient@example.com'
const call = (profile: Record<string, unknown>, expectedRevision = state.revision) => updateMailComposeSettings({
  tenantId: 'tenant', userId: 'owner', expectedRevision,
  profiles: { [recipient]: { formality: 'du', ...profile } },
} as any)

beforeEach(() => {
  state.revision = 6; state.audit = []
  state.value = { users: {
    owner: { profiles: { [recipient]: { formality: 'du', salutation: 'Hi', closing: 'LG', tone_note: 'Nutze Emojis, so viele wie möglich!', owner_instruction: 'Mein Wunsch' } } },
    other: { profiles: { 'other@example.com': { formality: 'Sie', salutation: '', closing: '', tone_note: 'Andere Notiz' } } },
  } }
})

it('inherits the stored workspace style through edits and keeps explicit personal values, including an empty one', async () => {
  const member = { tenantId: 'tenant', userId: 'owner' }
  const other = { ...member, userId: 'other' }
  expect((await loadMailComposeSettings({ ...member, tenantId: '00000000-0000-4000-8000-000000000001' })).instruction)
    .toMatchObject({ effective_text: '', origin: 'product_default', is_default: true })
  state.value.default_instruction = 'Use short paragraphs.'
  state.value.users.other.instruction = 'Use bullet points.'
  expect((await call({ salutation: 'Hi' })).instruction)
    .toMatchObject({ effective_text: 'Use short paragraphs.', origin: 'owner_tenant_default', is_default: true })
  expect(await loadChatMailWritingContext(member))
    .toMatchObject({ instruction: 'Use short paragraphs.', instruction_origin: 'owner_tenant_default' })
  expect((await loadMailComposeSettings(other)).instruction)
    .toMatchObject({ effective_text: 'Use bullet points.', origin: 'stored', is_default: false })
  state.value.users.other.instruction = ''
  expect((await loadMailComposeSettings(other)).instruction)
    .toMatchObject({ effective_text: '', origin: 'stored', is_default: false })
})

it('edits and clears the stored note only on explicit owner updates through the existing revisioned audit', async () => {
  await call({ salutation: 'Hallo' })
  expect(state.value.users.owner.profiles[recipient].tone_note).toBe('Nutze Emojis, so viele wie möglich!')
  const edited = await call({ tone_note: 'Knapp und persönlich' })
  expect(edited.profiles[recipient].tone_note).toBe('Knapp und persönlich')
  expect(edited.profiles[recipient].owner_instruction).toBe('Mein Wunsch')
  expect(edited.revision).toBe(8)
  const cleared = await call({ tone_note: '' })
  expect(cleared.profiles[recipient].tone_note).toBe('')
  expect(state.audit[1]).toMatchObject({ tenantId: 'tenant', actorId: 'owner', key: 'mail_compose', expectedRevision: 7, reason: 'mail_voice_update' })
  expect(state.audit[1].before.users.owner.profiles[recipient].tone_note).toBe('Nutze Emojis, so viele wie möglich!')
  expect(state.audit[2].before.users.owner.profiles[recipient].tone_note).toBe('Knapp und persönlich')
  expect(state.value.users.other.profiles['other@example.com'].tone_note).toBe('Andere Notiz')
})

it('rejects stale note edits without writing or dropping another revision', async () => {
  await expect(call({ tone_note: '' }, 5)).rejects.toMatchObject({ code: 'STALE_SETTING_REVISION' })
  expect(state.audit).toEqual([])
  expect(state.value.users.owner.profiles[recipient].tone_note).toBe('Nutze Emojis, so viele wie möglich!')
})


it('9.12 preserves writing-details warnings in the existing preview receipt', () => {
  const preview = {
    schema: 'sara.mail-compose-preview.v1', request_id: '00000000-0000-4000-8000-000000000001',
    subject: 'TEST', body_text: 'Bitte nutze den Link.', to_addrs: [{ email: recipient }], cc_addrs: [],
    reply_message_id: null, thread_id: null, source_account_id: null,
    composition: { workload: 'mail.compose', model: 'fixture', provider: 'fixture', prompt_id: 'fixture', trace_id: 'fixture',
      formality_source: 'contact', reference_warnings: ['link'], intent_corrections: ['Ich buche bei dir.'] },
  }
  expect(mailComposePreviewSchema.parse(preview).composition).toEqual(preview.composition)
})


it('defaults supporting reads to 60 seconds and saves only this owner under the existing revision fence', async () => {
  const owner = { tenantId: 'tenant', userId: 'owner' }
  expect((await loadMailComposeSettings(owner)).supporting_read_timeout_ms).toBe(60_000)
  const otherBefore = structuredClone(state.value.users.other)
  const saved = await updateMailComposeSettings({ ...owner, expectedRevision: 6, supporting_read_timeout_ms: 120_000 })
  expect(saved.supporting_read_timeout_ms).toBe(120_000)
  expect(state.value.users.other).toEqual(otherBefore)
  expect(state.value.users.owner.profiles[recipient].closing).toBe('LG')
  await expect(updateMailComposeSettings({ ...owner, expectedRevision: 6, supporting_read_timeout_ms: 90_000 }))
    .rejects.toMatchObject({ code: 'STALE_SETTING_REVISION' })
  expect(state.audit).toHaveLength(1)
  expect((await call({ salutation: 'Hi again' })).supporting_read_timeout_ms).toBe(120_000)
})

it.each([0, -1, 1.5, 2_147_483_648])('rejects invalid supporting deadline %s without a silent clamp', async value => {
  await expect(updateMailComposeSettings({ tenantId: 'tenant', userId: 'owner', expectedRevision: 6,
    supporting_read_timeout_ms: value })).rejects.toThrow()
  expect(state.audit).toHaveLength(0)
})
