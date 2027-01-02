import { Marked, type Token } from 'marked'
import { resolveGlossaryTerm } from '../ai-employees/canonical/glossary/registry'
import { resolveConfiguredSaraChatLink } from '../utils/saraChatLinks'

const REFERENCE_FIELD_INSTRUCTION = 'Use the reference exactly as the read showed it, for example "[12]" from the heading of the entry.'

export class ModelReferenceUnavailableError extends Error {
  constructor() { super('This is about the reference, not about the action: no read of this turn showed it, and nothing was executed. Read the entry again and give the reference exactly as that read shows it, such as the number in its heading, "[12]", or the address it names.') }
}

/** The model-facing identity boundary. These aliases select already visible values;
 * they never replace native authorization, read evidence or optimistic concurrency. */
export interface ModelReferenceScope {
  tenantId: string
  actorId: string
  sessionId: string
  runId: string
  turnId: string
}

export interface ModelReferenceBinding extends ModelReferenceScope {
  handle: string
  value: string
}

export interface ModelReferenceState {
  modelReferences?: Map<string, ModelReferenceBinding>
  modelReferenceSequence?: number
  recordChangeReferences?: ReadonlyMap<string, { id: string; kind: string }>
}

/** Handles can be embedded in URLs or filenames. Lex their complete spelling;
 * surrounding word characters are data, not alias boundaries. The complete numeric
 * suffix prevents broker_reference_1 from selecting broker_reference_10's binding. */
function* referenceTokens(text: string): Generator<{ handle: string; start: number; end: number }> {
  let start = text.indexOf('broker_')
  while (start !== -1) {
    let end = start + 'broker_'.length
    const kindStart = end
    while ((text[end] >= 'a' && text[end] <= 'z') || text[end] === '_') end++
    // No sign with the number 0 is ever issued. Written by the model it is refused like every other unknown sign.
    if (end > kindStart && text[end - 1] === '_' && text[end] >= '0' && text[end] <= '9') {
      do { end++ } while (text[end] >= '0' && text[end] <= '9')
      yield { handle: text.slice(start, end), start, end }
    }
    start = text.indexOf('broker_', Math.max(start + 'broker_'.length, end))
  }
}
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
// Recognize complete references before their UUID/hash constituents. This is syntax,
// independent of any tool, adapter, source meaning or business workflow.
const IDENTIFIER = new RegExp(`(?:[a-z][a-z0-9_]*:)?${UUID}(?::[a-z0-9_-]+)*|\\b(?:art|asset|rev)_[a-z0-9]{12,}\\b|\\b(?=[0-9a-f]{32,64}\\b)(?=[0-9a-f]*[a-df])[0-9a-f]{32,64}\\b`, 'gi')
const PRIVATE_SLOT = /(?:^|_)(?:id|ref|cursor|token|hash|sha256|etag)$/i
// A capability such as sara.web.research is a name that is given back as it stands, never an opaque value.
const CAPABILITY_NAME = /^[a-z][a-z_-]*(?:\.[a-z][a-z_-]*)+$/
const EXISTING_HANDLE = /^(?:record_[a-z_]+_[1-9][0-9]*|broker_[a-z_]+_[1-9][0-9]*)$/
const sameOwner = (a: ModelReferenceScope, b: ModelReferenceScope) =>
  a.tenantId === b.tenantId && a.actorId === b.actorId && a.sessionId === b.sessionId
const sameTurn = (a: ModelReferenceScope, b: ModelReferenceScope) =>
  sameOwner(a, b) && a.runId === b.runId && a.turnId === b.turnId

function kind(value: string, key: string): string {
  const typed = /^([a-z][a-z_]*):/i.exec(value)?.[1]
  const name = (typed ?? key.replace(/_(?:id|ref|cursor|token|hash|sha256|etag)$/i, '')).toLowerCase()
  try { return resolveGlossaryTerm('store', name) } catch { return 'reference' }
}

/** Leaves these passages of a text exactly as they are and projects what stands around them. Each comes with the words
 * of our own before it, so that none is found by chance. */
export function aroundPassages(text: string, passages: readonly string[], project: (part: string) => string): string {
  for (const passage of passages) {
    const at = passage ? text.indexOf(passage) : -1
    if (at >= 0) return aroundPassages(text.slice(0, at), passages, project) + passage +
      aroundPassages(text.slice(at + passage.length), passages, project)
  }
  return project(text)
}

/** One session-local sequence; the same visible value always has the same spelling.
 * Reappearance in the currently authorized request renews only its selection scope. */
export function createModelReferenceEgress(store: ModelReferenceState, scope: ModelReferenceScope) {
  store.modelReferences ??= new Map()
  const values = new Map([...store.modelReferences.values()]
    .filter(binding => sameOwner(binding, scope)).map(binding => [binding.value, binding]))
  const knownKinds = new Map([...(store.recordChangeReferences?.values() ?? [])].map(binding => [binding.id, binding.kind]))
  const issue = (value: string, key = 'reference'): string => {
    let binding = values.get(value)
    if (!binding) {
      const handle = `broker_${kind(value, knownKinds.get(value) ?? key)}_${store.modelReferenceSequence = (store.modelReferenceSequence ?? 0) + 1}`
      binding = { ...scope, handle, value }
      store.modelReferences!.set(handle, binding)
      values.set(value, binding)
    } else Object.assign(binding, { runId: scope.runId, turnId: scope.turnId })
    return binding.handle
  }
  const text = (value: string, key = ''): string => {
    // Existing, host-persisted aliases in an authorized history remain stable across turns.
    for (const { handle } of referenceTokens(value)) {
      const binding = store.modelReferences!.get(handle)
      if (binding && sameOwner(binding, scope)) Object.assign(binding, { runId: scope.runId, turnId: scope.turnId })
    }
    const strings = value.replace(/"(?:\\.|[^"\\])*"/g, (token, offset: number) => {
      // JSON keys are vocabulary, never reference values. Keep their exact bytes.
      if (/^\s*:/.test(value.slice(offset + token.length))) return token
      let parsed: unknown
      try { parsed = JSON.parse(token) } catch { return token }
      if (typeof parsed !== 'string') return token
      const keyToken = /("(?:\\.|[^"\\])*")\s*:\s*$/.exec(value.slice(Math.max(0, offset - 256), offset))?.[1]
      const slot = keyToken ? JSON.parse(keyToken) as string : key
      const rendered = primitive(parsed, slot)
      return rendered === parsed ? token : JSON.stringify(rendered)
    })
    return strings.replace(IDENTIFIER, value =>
      // A Git commit is readable evidence. An opaque ID in a private slot was already bound above.
      /^[a-f0-9]{40}$/i.test(value) ? value : issue(value, key))
  }
  const primitive = (value: string, key: string): string => {
    // A private scalar is one opaque value. Scan its JSON container, never its
    // interior first: quoted fragments must not leave the rest of a token exposed.
    if (PRIVATE_SLOT.test(key) && value.length > 0 && !EXISTING_HANDLE.test(value) && !CAPABILITY_NAME.test(value)) return issue(value, key)
    return text(value, key)
  }
  const project = (value: unknown, key = ''): unknown => {
    // JSON-in-text is scanned as string tokens, so large numbers, quotes and all
    // unchanged whitespace retain their exact bytes.
    if (typeof value === 'string') return primitive(value, key)
    if (Array.isArray(value)) return value.map(child => project(child, key))
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      .map(([key, child]) => [text(key), project(child, key)]))
    return value
  }
  const tools = <T>(value: T): T => {
    const schema = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(schema)
      if (!value || typeof value !== 'object') return value
      const result = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, schema(child)]))
      if (result.type === 'string' && result.format === 'uuid') {
        // Same tool, fields and string type. UUID validation belongs after ingress,
        // never in the contract shown to a model that must not manufacture UUIDs.
        delete result.format
        result.description = [result.description, REFERENCE_FIELD_INSTRUCTION].filter(Boolean).join(' ')
      }
      return result
    }
    return schema(project(value)) as T
  }
  return { text, project, tools }
}

/** Single ingress, before host enrichment. Old literal forms continue through the
 * existing validators. An invented/foreign/stale alias never falls through as a name. */
export function resolveModelReferences<T>(value: T, store: ModelReferenceState, scope: ModelReferenceScope): T {
  const text = (value: string): string => {
    const strings = value.replace(/"(?:\\.|[^"\\])*"/g, (token, offset: number) => {
      if (/^\s*:/.test(value.slice(offset + token.length))) return token
      let parsed: unknown
      try { parsed = JSON.parse(token) } catch { return token }
      if (typeof parsed !== 'string') return token
      const restored = text(parsed)
      return restored === parsed ? token : JSON.stringify(restored)
    })
    let restored = '', end = 0
    for (const token of referenceTokens(strings)) {
      // Resolve only an exact issued binding; the lexer never grants authority.
      const binding = store.modelReferences?.get(token.handle)
      if (!binding || !sameTurn(binding, scope)) throw new ModelReferenceUnavailableError()
      // A sign can stand for a typed reference. Written behind that same type, as our texts ask for person:<uuid>
      // ("person:broker_person_3"), it is one reference and not two.
      const before = strings.slice(end, token.start), type = /^[a-z][a-z0-9_]*:/i.exec(binding.value)?.[0]
      const typedTwice = type !== undefined && before.endsWith(type) && !/[a-z0-9_:]/i.test(before.at(-type.length - 1) ?? '')
      restored += (typedTwice ? before.slice(0, -type.length) : before) + binding.value
      end = token.end
    }
    return restored + strings.slice(end)
  }
  const resolve = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value)
    if (Array.isArray(value)) return value.map(resolve)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [text(key), resolve(child)]))
    return value
  }
  return resolve(value) as T
}

/** The text a model wrote with the values its signs stood for, to be stored beyond the turn. A sign that was never
 * issued to this owner stays as written. */
export function restoreIssuedReferences(text: string, store: ModelReferenceState,
  owner: Pick<ModelReferenceScope, 'tenantId' | 'actorId' | 'sessionId'>): string {
  let restored = '', end = 0
  for (const token of referenceTokens(text)) {
    const binding = store.modelReferences?.get(token.handle)
    if (!binding || !sameOwner(binding, { ...owner, runId: '', turnId: '' })) continue
    restored += text.slice(end, token.start) + binding.value
    end = token.end
  }
  return restored + text.slice(end)
}

const CHAT_ROUTE = /^(?:https?:\/\/[^/\s]+)?\/chat\/?\?/u
const CHAT_SELECTOR = new RegExp(`^${UUID}$`, 'iu')
const REPLY_IDENTIFIER = new RegExp(`^(?:[a-z][a-z0-9_]*:)?${UUID}$`, 'iu')

/** Restore the destinations of chats and records and render references in reply text. Navigation retains its own authorization. */
export function resolveModelChatLinks(
  content: string, store: ModelReferenceState, scope: ModelReferenceScope, onOmitted?: (reference: string) => void,
): {
  text: string; omissionCount: number
} {
  if (!content.includes('broker_')) return { text: content, omissionCount: 0 }

  /** Every other address takes back the identity the model saw in it, so it reads as in its source. The reply tool restores
   * the same. A cursor or token of ours is no part of an address: such a link, or one that names nothing here, leads nowhere. */
  function originalDestination(href: string): string | null {
    let restored = '', end = 0
    for (const token of referenceTokens(href)) {
      const binding = store.modelReferences?.get(token.handle)
      if (!binding || !sameTurn(binding, scope) || binding.value.replace(IDENTIFIER, '')) return null
      // A page of the app names its record without the kind.
      restored += href.slice(end, token.start) + (href.startsWith('/') && REPLY_IDENTIFIER.test(binding.value) ? binding.value.slice(binding.value.indexOf(':') + 1) : binding.value)
      end = token.end
    }
    return restored + href.slice(end)
  }

  function resolveDestination(href: string): string | null {
    if (referenceTokens(href).next().done) return href
    if (!CHAT_ROUTE.test(href)) return originalDestination(href)
    if (!href.startsWith('/')) {
      if (!URL.canParse(href)) return originalDestination(href)
      const url = new URL(href)
      if (url.username || url.password || !resolveConfiguredSaraChatLink(url)) return originalDestination(href)
    }

    try {
      // Only a conversation or message selector belongs in a chat citation. A model can
      // also see aliases for private scalars, which must never become URL query values.
      const queryStart = href.indexOf('?') + 1
      const fragmentStart = href.search(/(?<!&)#/u)
      const queryEnd = fragmentStart < 0 ? href.length : fragmentStart
      const selectors = /(^|&(?:amp;|#38;|#x26;)?)((?:conversation|message)=)([^&#]*)/gu
      const query = href.slice(queryStart, queryEnd).replace(selectors, (_match, separator: string, name: string, value: string) => {
        if (referenceTokens(value).next().done) return separator + name + value
        const id = resolveModelReferences(value, store, scope)
        if (!CHAT_SELECTOR.test(id)) throw new ModelReferenceUnavailableError()
        return separator + name + id
      })
      const candidate = href.slice(0, queryStart) + query + href.slice(queryEnd)
      return referenceTokens(candidate).next().done ? candidate : null
    } catch (error) {
      if (!(error instanceof ModelReferenceUnavailableError)) throw error
      return null
    }
  }

  const edits: Array<{ start: number; end: number; value: string; isText?: true }> = []
  let omissionCount = 0
  // Marked recognizes links in lists and tables and leaves prose and code spans opaque.
  // Keep the destination edits separate from the text so aliases cannot bypass link resolution.
  function collectEdits(tokens: Token[], cursor: number, limit: number): number {
    for (const token of tokens) {
      const start = content.indexOf(token.raw, cursor)
      const end = start + token.raw.length
      const located = start >= 0 && end <= limit && token.raw.length > 0
      if (token.type === 'link' || token.type === 'def' || token.type === 'image') {
        if (!located) continue
        const { raw, href } = token
        const resolved = resolveDestination(href)
        const unlabeled = raw === href || raw === `<${href}>`
        const opener = raw.indexOf(token.type === 'def' ? ']:' : '](')
        if (resolved === null) {
          omissionCount += 1
          onOmitted?.(href)
          const value = token.type === 'def' ? raw.slice(raw.trimEnd().length)
            : unlabeled ? '' : opener >= 0 ? raw.slice(raw.indexOf('[') + 1, opener) : token.text
          edits.push({ start, end, value, isText: true })
        } else if (resolved !== href || !referenceTokens(href).next().done) {
          // Reference-style links keep their original label and use the rewritten definition.
          if (unlabeled) {
            const offset = raw.startsWith('<') ? 1 : 0
            edits.push({ start: start + offset, end: start + offset + href.length, value: resolved })
          } else if (opener >= 0) {
            const destination = /^\s*<?([^\s<>()]+)/u.exec(raw.slice(opener + 2))
            if (destination?.[1].replace(/\\(?=[\p{P}\p{S}])/gu, '') === href) {
              const offset = opener + 2 + destination[0].length - destination[1].length
              edits.push({
                start: start + offset, end: start + offset + destination[1].length,
                value: resolved === href ? destination[1] : resolved,
              })
            }
          }
        }
      } else {
        const children: Token[] | undefined = token.type === 'list' ? token.items
          : token.type === 'table' ? [...token.header, ...token.rows.flat()].flatMap(cell => cell.tokens)
          : 'tokens' in token ? token.tokens : undefined
        if (children) cursor = collectEdits(children, located ? start : cursor, located ? end : limit)
      }
      if (located) cursor = end
    }
    return cursor
  }
  collectEdits(new Marked({ gfm: true }).lexer(content), 0, content.length)

  function resolveReplyText(value: string): string {
    let restored = '', end = 0
    for (const token of referenceTokens(value)) {
      restored += value.slice(end, token.start)
      const binding = store.modelReferences?.get(token.handle)
      if (binding && sameTurn(binding, scope) && REPLY_IDENTIFIER.test(binding.value)) {
        restored += binding.value
      } else {
        omissionCount += 1
        onOmitted?.(token.handle)
      }
      end = token.end
    }
    return restored + value.slice(end)
  }

  let text = '', cursor = 0
  for (const edit of edits) {
    text += resolveReplyText(content.slice(cursor, edit.start))
    text += edit.isText ? resolveReplyText(edit.value) : edit.value
    cursor = edit.end
  }
  text += resolveReplyText(content.slice(cursor))
  return { text, omissionCount }
}

/** Store repeated owner/run scope once, not five UUIDs in every alias row. No
 * binding is omitted: a frozen tape must remain exactly recoverable. */
export function serializeModelReferences(store: ModelReferenceState): Array<{
  scope: ModelReferenceScope; references: Array<[string, string]>
}> {
  const groups = new Map<string, { scope: ModelReferenceScope; references: Array<[string, string]> }>()
  for (const binding of store.modelReferences?.values() ?? []) {
    const { tenantId, actorId, sessionId, runId, turnId } = binding
    const scope = { tenantId, actorId, sessionId, runId, turnId }
    const key = JSON.stringify(scope)
    const group = groups.get(key) ?? { scope, references: [] }
    group.references.push([binding.handle, binding.value])
    groups.set(key, group)
  }
  return [...groups.values()]
}

export function hydrateModelReferences(store: ModelReferenceState, value: unknown): void {
  if (!Array.isArray(value)) return
  for (const group of value) {
    if (!group || typeof group !== 'object' || !group.scope || !Array.isArray(group.references) ||
      !['tenantId', 'actorId', 'sessionId', 'runId', 'turnId']
        .every(key => typeof group.scope[key] === 'string' && group.scope[key])) continue
    for (const item of group.references) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || typeof item[1] !== 'string' ||
        !/^broker_[a-z_]+_[1-9][0-9]*$/.test(item[0])) continue
      const { tenantId, actorId, sessionId, runId, turnId } = group.scope
      store.modelReferences ??= new Map()
      store.modelReferences.set(item[0], { tenantId, actorId, sessionId, runId, turnId, handle: item[0], value: item[1] })
      store.modelReferenceSequence = Math.max(store.modelReferenceSequence ?? 0, Number(item[0].split('_').at(-1)))
    }
  }
}
