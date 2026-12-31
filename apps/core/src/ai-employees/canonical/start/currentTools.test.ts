import { expect, it } from 'vitest'
import { workspaceReadSingleSchema } from '../tools/schemas'
import { readCurrentTools } from './currentTools'

type Schema = Record<string, any>
const key = { tenantId: 't', actorId: 'a', threadId: 'h', turnId: 'u', messageId: 'm', sessionId: 's', agentId: 'g' }
const offered = async () => (await readCurrentTools({} as never, { key, content: 'Hallo' } as never, {} as never,
  { surface: 'two_rail', onboarding: null, proactive: false } as never)).wireTools

it('sends every chat round one short catalogue', async () => {
  const tools = await offered()
  // The order counts: with the program first, SARA took workspace_read for a part of it and did not call it.
  expect(tools.map(tool => tool.name)).toEqual(['workspace_read', 'mail_latest', 'chat_message_create', 'knowledge_remember',
    'get_my_capabilities', 'execute', 'sara_code_mode'])
  const wire = JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ type: 'function', function: { name, description, parameters: inputSchema } })))
  // The list of the first request stays within 30 KB. It had grown to 74 KB unnoticed.
  expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(30 * 1024)
  expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(30_000)
  // The list once pointed to a door whose contract the chat does not get.
  expect(wire).not.toContain('operation=data.query')
  expect(wire).toContain('Sign printed by any read this turn')
  expect(wire).toContain('Open specific gaps with knowledge detail')
  expect(wire).not.toContain('only an atomic_unit reference')
  expect(wire).toContain('calendar_days')
  expect(wire).toContain("message's local date; end exclusive")
})

it('shows each domain of a read only its own fields and what it requires', async () => {
  const read = (await offered()).find(tool => tool.name === 'workspace_read')!.inputSchema as Schema
  const { properties: common, required, anyOf } = read.properties.reads.items as Schema
  expect(required).toEqual(['domain'])
  expect(anyOf).toHaveLength(workspaceReadSingleSchema.options.length)
  for (const { shape } of workspaceReadSingleSchema.options as unknown as { shape: Schema }[]) {
    const form = (anyOf as Schema[]).find(entry => entry.properties.domain.const === shape.domain.value)!
    for (const [field, contract] of Object.entries(form.properties)) {
      if (contract === false) {
        expect(Object.keys(shape), `${shape.domain.value} excludes ${field}`).not.toContain(field)
      } else expect(Object.keys(shape), shape.domain.value).toContain(field)
    }
    for (const field of ['answer_contract', ...(shape.read_mode?.safeParse(undefined).success ? [] : ['read_mode'])])
      expect(form.required, shape.domain.value).toContain(field)
  }
  // The chat does not show the schema's own field texts, so a read explained only there is never asked for.
  const calendar = (anyOf as Schema[]).find(entry => entry.properties.domain.const === 'calendar')!
  expect(calendar.properties.filters.description).toContain('intent "preparation" when the user asks what to prepare')
  expect(Object.keys(common).sort()).toEqual(['answer_contract', 'count', 'page', 'question', 'record_ref', 'status_message'])
})
