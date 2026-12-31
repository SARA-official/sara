// The text of a reply stands on its own. An unusable field beside it never costs the finished answer or
// another model round. It is left out and logged by name. What the reader would miss is said in the answer.
import { chatReplyRetainedCopy } from '../../../services/chat/chatSemanticMessages'
import { detectCurrentMessageLanguage } from '../promptContext'
import { isLegacyDeliveredChatMarker } from '../runtime/chatTranscriptReceipt'
import { chatMessageCreateExecutionSchema, replyFocusInputSchema } from '../tools/schemas'

const { response_choices: choicesSchema, response_language: languageSchema } = chatMessageCreateExecutionSchema.shape

/** Every readable text inside a value of the wrong shape, in its order. */
function texts(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : []
  return value && typeof value === 'object' ? Object.values(value).flatMap(texts) : []
}

type Option = { label: string; answer?: string }
const line = (value: unknown) => (typeof value === 'number' ? String(value) : texts(value)[0])?.replace(/\s*\n\s*/g, ' ')

/** Every option in a value of the wrong shape: wrapped, keyed, as JSON text or as plain lines. A list that
 * names only some of them would be wrong, so an unknown shape rather shows too much. */
function options(value: unknown): Option[] {
  if (typeof value === 'string') {
    if (/^\s*[[{]/.test(value)) try { return options(JSON.parse(value)) } catch { /* Ordinary text. */ }
    return value.split('\n').map(text => text.replace(/^\s*[-*•]\s+/, '').trim()).filter(Boolean).map(label => ({ label }))
  }
  // Inside a list each text is one option, also over several lines.
  if (Array.isArray(value)) return value.flatMap(item => typeof item === 'string' && !/^\s*[[{]/.test(item) ? options(line(item)) : options(item))
  if (!value || typeof value !== 'object') return typeof value === 'number' ? [{ label: String(value) }] : []
  const row = value as Record<string, unknown>
  const wrapped = Object.entries(row).filter(([, item]) => Array.isArray(item)).map(([key]) => key)
  const own = line(row.label)
  // A list under value holds options. Without a label of its own, so does an object there.
  const answer = Array.isArray(row.value) || (!own && typeof row.value === 'object') ? undefined : line(row.value)
  const label = own ?? line(row.text) ?? line(row.title) ?? line(row.name) ?? answer
  const nested = Object.values(row).filter(item => item && typeof item === 'object')
  const list = wrapped.some(key => /^(response_)?(options|choices|items|values?)$/.test(key))
  if (label && !list && (answer || !nested.length || (own && !wrapped.length))) return [{ label, answer }]
  if (!wrapped.length) return Object.values(row).flatMap(options)
  // The text beside a list of options is their heading. Otherwise it may be an option itself.
  const heading = !label || (list && !answer)
  // A text under any other name, like "other", can be one more option.
  const beside = list ? Object.entries(row).flatMap(([key, item]) =>
    typeof item === 'string' && !/^(label|text|title|name|value|question|heading|prompt|description|type|kind|id)$/.test(key) ? options(item) : []) : []
  return [...heading ? [] : [{ label }], ...nested.flatMap(options), ...beside]
}

/** Two options can share their visible text. Then the answer behind each tells them apart. */
function optionLines(value: unknown): string[] {
  const all = options(value)
  return [...new Set(all.map(({ label, answer }) =>
    answer && all.some(other => other.label === label && other.answer !== answer) ? `${label}: ${answer}` : label))]
}

// A textual envelope has no tool authority. Keep it as a draft for the model,
// never deserialize its fields or publish them as prose. Quoted examples stay text.
export function isTextualReplyEnvelope(text: string): boolean {
  return /^\s*<chat_message_create\s*>\s*\{?\s*["']?(?:content|details|focus|sources|response_language|response_choices)["']?\s*:/iu.test(text)
}

export function admitReplyFields(content: string, payload: Record<string, unknown>) {
  const dropped: string[] = []
  const drop = (field: string) => { if (!dropped.includes(field)) dropped.push(field); return undefined }
  const { focus, response_choices: choices, response_language: language } = payload

  const parsedLanguage = languageSchema.safeParse(language ?? undefined)
  if (!parsedLanguage.success) drop('response_language')
  if (payload.details != null && typeof payload.details !== 'string') drop('details')
  let details = typeof payload.details === 'string' ? payload.details : texts(payload.details).join('\n') || undefined
  // The writer refuses the whole reply for an internal delivery receipt in this field.
  if (details && isLegacyDeliveredChatMarker(details)) details = drop('details')
  // One source without its list is still a source. One with two different references is reported as unlinked by the binding.
  const { sources } = payload
  const listed: unknown[] = Array.isArray(sources) ? sources : ['string', 'number'].includes(typeof sources) ||
    (sources && typeof sources === 'object' && ('ref' in sources || 'reference' in sources)) ? [sources] : []
  if (sources != null && !Array.isArray(sources)) drop('sources')

  let text = content
  const parsedChoices = choicesSchema.safeParse(choices ?? undefined)
  if (!parsedChoices.success) {
    drop('response_choices')
    const copy = chatReplyRetainedCopy(parsedLanguage.data ?? detectCurrentMessageLanguage(content))
    const labels = optionLines(choices)
    text += '\n\n' + (labels.length ? [copy.choicesAsText, ...labels.map((label, i) => `${i + 1}. ${label}`)].join('\n') : copy.choicesLost)
  }
  return {
    content: text, dropped,
    fields: {
      language: parsedLanguage.data,
      details,
      responseChoices: parsedChoices.data ?? undefined,
      focus: focus == null || replyFocusInputSchema.safeParse(focus).success ? focus ?? undefined : drop('focus'),
      sources: Array.isArray(sources) || listed.length ? listed : undefined,
      onboardingWebsiteDeclined: payload.onboarding_website_declined === true,
    },
  }
}

export type ReplyFields = ReturnType<typeof admitReplyFields>['fields']
