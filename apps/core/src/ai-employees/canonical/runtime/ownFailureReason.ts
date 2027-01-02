// Why a call failed, only in words this product wrote itself. The stored text of a failure can quote a provider, a web
// page or a record, so it is never repeated because it looks harmless. Three sources speak: a sentence that one named
// place writes without filling anything in, the names of the arguments SARA had sent, and the table of the tool contract.
import { failureDefinition } from '../tools/executor/executionToolErrors'
import { CALL, sentences } from './ownFailureSentences'

export { failureInOwnWords, OWN_FAILURE_SENTENCES } from './ownFailureSentences'

const PROGRAM: Record<string, string> = {
  wall_time_limit: 'The program reached its time limit.',
  incomplete_read: 'A read inside the program failed or did not finish.',
}
const forms = new Set(['string', 'number', 'boolean', 'object', 'array', 'null'])

/** The names SARA gave her own arguments, at any depth. Never a value. */
function argumentNames(value: unknown, names = new Set<string>()) {
  if (Array.isArray(value)) for (const item of value) argumentNames(item, names)
  else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) {
    if (/^[a-z][a-z0-9_]{0,63}$/i.test(name)) names.add(name)
    argumentNames(item, names)
  }
  return names
}

/** The arguments a refusal names. Only a name that stands in the call itself is taken, with the kind of value sent. */
function refusedArguments(text: string, input: unknown): string | undefined {
  const names = argumentNames(input), found = new Set<string>()
  for (const [, path, form] of text.matchAll(/(?:^|[\s;])([\w.[\]]+): received ([a-z]+)\b/g))
    if (forms.has(form!) && path!.split(/[.[\]]+/).filter(Boolean).every(part => /^\d+$/.test(part) || names.has(part)))
      found.add(path + ' (received ' + form + ')')
  for (const [, name] of text.matchAll(/Unrecognized key: \\?"(\w+)\\?"/g)) if (names.has(name!)) found.add(name + ' (not a declared field)')
  return found.size ? 'Refused arguments: ' + [...found].join(', ') + '.' : undefined
}

export function ownFailureReason(tool: string, input: unknown, body: Record<string, unknown> | undefined): string | undefined {
  if (!body) return
  const texts = [body.message, body.cause_message].filter((text): text is string => typeof text === 'string')
  const own = texts.filter(text => sentences.has(text))
  if (own.length) return own.join(' ')
  const code = typeof body.error_code === 'string' ? body.error_code : ''
  if (tool === 'code.run') return Object.hasOwn(PROGRAM, code) ? PROGRAM[code] : undefined
  if (Object.hasOwn(CALL, code)) return CALL[code]
  const refused = code === 'SCHEMA_VALIDATION_FAILED' || code === 'DATA_CHANGE_FIELD_NOT_ALLOWED'
    ? texts.map(text => refusedArguments(text, input)).find(Boolean) : undefined
  return refused ?? (code ? failureDefinition(tool, body, code)?.what_went_wrong : undefined)
}
