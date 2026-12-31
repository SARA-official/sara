// The call of a stored step in the form SARA made it: the tool she can call and that tool's own fields. A turn without
// the stored provider view is replayed with it. Nothing is added, and a field that the tool does not know stays out.
import { redactSensitiveForPersistence, redactSensitiveText } from '../../../services/logging/SensitiveLogRedaction'
import { CHAT_PROGRAM } from '../sdk/chatProgramName'

export type StoredCall = { name: string; payload: Record<string, unknown> }

let fields: ReadonlyMap<string, ReadonlySet<string>> | undefined
/** The fields of every current tool, and of a read per domain. Loaded once, before the first step is written. */
export async function readToolFields() {
  if (fields) return
  const [{ exposedToolSchemas, workspaceReadModelSingleSchema }, { z }] = await Promise.all([import('../tools/schemas'), import('zod')])
  const known = new Map<string, ReadonlySet<string>>([[CHAT_PROGRAM, new Set(['source'])]])
  const top = (node: any, names = new Set<string>()) => {
    for (const name of Object.keys(node?.properties ?? {})) names.add(name)
    for (const branch of [...node?.anyOf ?? [], ...node?.oneOf ?? [], ...node?.allOf ?? []]) top(branch, names)
    return names
  }
  for (const [name, schema] of Object.entries(exposedToolSchemas))
    known.set(name, top(z.toJSONSchema(schema as never, { io: 'input', unrepresentable: 'any' })))
  for (const option of workspaceReadModelSingleSchema.options)
    known.set('workspace_read:' + (option.shape.domain as unknown as { value: string }).value, new Set(Object.keys(option.shape)))
  fields = known
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const only = (input: Record<string, unknown>, form: string) => {
  const names = fields?.get(form)
  return Object.fromEntries(Object.entries(input).filter(([name, value]) => names?.has(name) && value !== undefined))
}

/** Every text of the arguments, at any depth. */
export function mapTexts<T>(value: T, change: (text: string) => string): T {
  if (typeof value === 'string') return change(value) as T
  if (Array.isArray(value)) return value.map(item => mapTexts(item, change)) as T
  return record(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, mapTexts(item, change)])) as T : value
}

export function storedCall(tool: string, stored: Record<string, unknown>): StoredCall {
  const safe = redactSensitiveForPersistence(stored), input = mapTexts(record(safe) ? safe : {}, redactSensitiveText)
  if (tool === 'code.run') return { name: CHAT_PROGRAM, payload: only(input, CHAT_PROGRAM) }
  // An operation that execute admitted is stored under its own name, with what execute was given.
  if (typeof input.operation === 'string' && record(input.arguments))
    return { name: 'execute', payload: { operation: input.operation, arguments: only(input.arguments, input.operation) } }
  if (tool !== 'workspace_read') return { name: tool, payload: only(input, tool) }
  const read = only(input, 'workspace_read:' + String(input.domain))
  return { name: tool, payload: Object.keys(read).length ? { reads: [read] } : {} }
}
