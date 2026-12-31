// Frame one validated reply. Presentation owns literal spans. The loop owns durable
// replacement and the canonical writer owns the final message, including any held tail.
import { unsettledQuoteOffset } from '../../../coreengine/presenter/presentationQuotes'
import { UnconfirmedReplyWithdrawal } from './verifiedReplyWithdrawal'
import { ProviderVisiblePartialError, ProviderVisiblePartialRecoveryError, type ProviderStreamDelta } from '../../../ai-runtime/gateway/types'
import { leadingLegacySaraReplyHeaderLength, trailingHistoricalMetadataHoldLength } from './chatWireCuts'
import { isChatMemoryWrite } from './chatToolWave'

type Path = Array<string | number>
type ReplyWrapperField = 'tool_name' | 'operation'
type Frame = {
  kind: 'object' | 'array'; path: Path; state: 'key_or_end' | 'key' | 'colon' | 'value_or_end' | 'value' | 'comma';
  key?: string; index: number; keys: Set<string>
}
class ReplyPrefixError extends Error {
  completeContent?: string
}
type ReplyStreamRefusalBranch = 'start_after_release' | 'lean_tool_call' | 'no_attempt_or_blocked' |
  'invalid_index' | 'id_after_release' | 'second_call' | 'json_invalid' | 'object_content' |
  'not_prefix' | 'final_incomplete' | 'final_mismatch'
const invalid = () => new ReplyPrefixError('The streamed reply arguments changed or are not valid JSON.')
const samePath = (a: Path, b: Path) => a.length === b.length && a.every((part, index) => part === b[index])
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

/** Decode literal JSON strings only. An unfinished escape/surrogate never becomes a replacement. */
function stringPrefix(input: string, start: number) {
  let value = '', index = start + 1
  while (index < input.length) {
    const char = input[index++]!
    if (char === '"') return { value, next: index, closed: true }
    if (char.charCodeAt(0) < 0x20) throw invalid()
    if (char !== '\\') { value += char; continue }
    if (index === input.length) return { value, next: index, closed: false }
    const escape = input[index++]!
    if (escape === 'u') {
      const hex = input.slice(index, index + 4)
      if (!/^[0-9a-f]*$/i.test(hex)) throw invalid()
      if (hex.length < 4) return { value, next: input.length, closed: false }
      value += String.fromCharCode(Number.parseInt(hex, 16)); index += 4
    } else {
      const escaped: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
      if (!(escape in escaped)) throw invalid()
      value += escaped[escape]
    }
  }
  return { value, next: index, closed: false }
}

/** Cumulative strict tokenizer: reads a prefix, never repairs JSON or interprets private fields. */
function literalReplyPrefix(input: string, wrapper: ReplyWrapperField | false) {
  const wanted: Path = wrapper ? ['arguments', 'content'] : ['content']
  const stack: Frame[] = []
  let index = 0, root = false, complete = false, content: string | undefined, toolName: string | undefined
  let contentClosed = false
  const valueDone = () => {
    if (!stack.length) { complete = true; return }
    const frame = stack[stack.length - 1]!
    frame.state = 'comma'
    if (frame.kind === 'array') frame.index += 1
  }
  const capture = (path: Path, value: string, closed: boolean) => {
    if (samePath(path, wanted)) { content = value; contentClosed = closed }
    if (wrapper && samePath(path, [wrapper]) && closed) toolName = value
  }
  try {
    while (index < input.length) {
      const char = input[index]!
      if (/[ \t\r\n]/.test(char)) { index += 1; continue }
      if (complete) throw invalid()
      const frame = stack[stack.length - 1]
      if (frame?.state === 'colon') {
        if (char !== ':') throw invalid()
        frame.state = 'value'; index += 1; continue
      }
      if (frame?.state === 'comma') {
        if (char === ',') { frame.state = frame.kind === 'object' ? 'key' : 'value'; index += 1; continue }
        if (char !== (frame.kind === 'object' ? '}' : ']')) throw invalid()
        stack.pop(); index += 1; if (!stack.length) complete = true
        continue
      }
      if (frame && ((frame.kind === 'object' && frame.state === 'key_or_end' && char === '}') ||
        (frame.kind === 'array' && frame.state === 'value_or_end' && char === ']'))) {
        stack.pop(); index += 1; if (!stack.length) complete = true
        continue
      }
      if (frame?.kind === 'object' && ['key', 'key_or_end'].includes(frame.state)) {
        if (char !== '"') throw invalid()
        const key = stringPrefix(input, index)
        if (!key.closed) break
        const path = [...frame.path, key.value]
        if (frame.keys.has(key.value) && (samePath(path, wanted) ||
          (wrapper && (samePath(path, [wrapper]) || samePath(path, ['arguments']))))) throw invalid()
        frame.keys.add(key.value); frame.key = key.value; frame.state = 'colon'; index = key.next
        continue
      }
      if (!frame && root) throw invalid()
      const path: Path = frame ? [...frame.path, frame.kind === 'object' ? frame.key! : frame.index] : []
      if (!root) { if (char !== '{') throw invalid(); root = true }
      if (char === '{' || char === '[') {
        if (frame) valueDone()
        stack.push({ kind: char === '{' ? 'object' : 'array', path,
          state: char === '{' ? 'key_or_end' : 'value_or_end', index: 0, keys: new Set() })
        index += 1; continue
      }
      if (char === '"') {
        const value = stringPrefix(input, index)
        capture(path, value.value, value.closed)
        index = value.next
        if (!value.closed) break
        valueDone(); continue
      }
      const end = input.slice(index).search(/[ \t\r\n,}\]]/)
      const token = end < 0 ? input.slice(index) : input.slice(index, index + end)
      if (!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(token)) {
        if (end < 0 && /^(?:t(?:r(?:u(?:e)?)?)?|f(?:a(?:l(?:s(?:e)?)?)?)?|n(?:u(?:l(?:l)?)?)?|-?\d*(?:\.\d*)?(?:[eE][+-]?\d*)?)$/.test(token)) break
        throw invalid()
      }
      index += token.length; valueDone()
    }
  } catch (error) {
    // A closing quote and invalid trailer can arrive in the same provider fragment.
    if (error instanceof ReplyPrefixError && contentClosed && (!wrapper || toolName === 'chat_message_create')) {
      error.completeContent = content
    }
    throw error
  }
  return { content, contentClosed, eligible: !wrapper || toolName === 'chat_message_create', complete }
}

/** A held trailing high surrogate can still receive its pair in the next argument fragment. */
function unicodePrefix(text: string): string {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code >= 0xdc00 && code <= 0xdfff) return text.slice(0, index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(index + 1)
      if (!(low >= 0xdc00 && low <= 0xdfff)) return text.slice(0, index)
      index += 1
    }
  }
  return text
}

/** One Lean framing contract for both streaming and final delivery; native tools remain JSON. */
export function parseLeanReplyText(raw: string, final = false):
  { kind: 'answer'; text: string; explicitKind: boolean } | { kind: 'needs_data' } | null {
  const input = raw.trimStart()
  const boundary = input.indexOf('\n')
  const line = (boundary < 0 ? input : input.slice(0, boundary)).trimEnd()
  const body = boundary < 0 ? '' : input.slice(boundary + 1).trimStart()
  if (line === 'KIND: needs_data') return body.trim() ? null : { kind: 'needs_data' }
  if (line === 'KIND: answer') {
    const text = final ? body.trimEnd() : body
    return text && (!final || unicodePrefix(text) === text) ? { kind: 'answer', text, explicitKind: true } : null
  }
  // An unmarked response is not streamed speculatively: only a normal provider final
  // may accept its complete text. A format omission alone never sends it to FULL.
  if (!final || line.startsWith('KIND:')) return null
  const text = input.trimEnd()
  return text && unicodePrefix(text) === text ? { kind: 'answer', text, explicitKind: false } : null
}

function publicPrefix(text: string): string {
  const closed = [...text.matchAll(/\S+\s+/gu)]
  const last = closed[closed.length - 3]
  let end = last ? last.index! + last[0].trimEnd().length : 0
  // Hold only an unfinished presentation unit, never the remainder after a completed one.
  // The canonical filter below still owns every replacement/removal. In particular an open
  // tool tag/code fence/list must not leak a body that its closing delimiter can remove.
  let fencedUntil = 0
  for (const match of text.matchAll(/```|<\/?[|｜]{1,2}DSML[|｜]{1,2}|<[a-z]|[a-z][a-z0-9_]*_ids?\b/giu)) {
    const index = match.index!
    if (index < fencedUntil) continue
    if (match[0] === '```') {
      const close = text.indexOf('```', index + 3)
      if (close < 0) { end = Math.min(end, index); break }
      fencedUntil = close + 3
    } else if (match[0].startsWith('<')) {
      const close = text.indexOf('>', index)
      if (close < 0) {
        // A closed ordinary comparison token (<beta) cannot grow into a pseudo-tool tag.
        const name = text.slice(index).match(/^<([a-z][a-z0-9_]*)/iu)?.[1]
        const providerControl = /^<\/?[|｜]/u.test(match[0])
        if (!providerControl && !name?.includes('_') && /\s/u.test(text.slice(index))) continue
        end = Math.min(end, index); break
      }
      const tag = text.slice(index, close + 1).match(/^<([a-z][a-z0-9]*_[a-z0-9_]+)\b/iu)
      if (tag && !new RegExp(`</${tag[1]}\\s*>`, 'iu').test(text.slice(close + 1))) {
        end = Math.min(end, index); break
      }
    } else {
      const list = text.slice(index + match[0].length).match(/^["'`]?(?:\s*[=:]\s*|\s+)\[/u)
      if (list && !text.slice(index + match[0].length + list[0].length).includes(']')) {
        end = Math.min(end, index > 0 && /["'`]/u.test(text[index - 1]!) ? index - 1 : index); break
      }
    }
  }
  return text.slice(0, end).trimEnd()
}

export interface ChatReplyStreamOptions {
  wrapperToolName: string | readonly string[]
  /** Source-validated Lean prose with one hidden KIND line, never native tool arguments. */
  leanText?: boolean
  streamIdPrefix?: string
  /** A clipped stream candidate inherits its settled first-line boundary from the full fragment. */
  filterText: (text: string, legacyHeaderLength?: number) => string
  // Only a runtime with a durable withdrawal checkpoint can retire a visible draft.
  withdrawDraft?: () => Promise<boolean>
  beforeRelease: () => Promise<void>
  release: (delta: { streamId: string; offset: number; content: string }) => Promise<boolean>
}
export interface ChatReplyStreamToolCall {
  id?: string
  name: string
  arguments?: unknown
  validationError?: unknown
}

// A broker rewrite can change link destinations after the provider has streamed
// them. Keep the provider's arguments private to the continuity checks.
const authoredChatLinkArguments = new WeakMap<ChatReplyStreamToolCall, Record<string, unknown>>()

export function rememberAuthoredChatLinkArguments(
  call: ChatReplyStreamToolCall, args: Record<string, unknown>
): void {
  authoredChatLinkArguments.set(call, args)
}

export function chatReplyStreamArguments(call: ChatReplyStreamToolCall): unknown {
  return authoredChatLinkArguments.get(call) ?? call.arguments
}

/** Foreground framing only. It neither authorizes nor persists a final answer. Await consume. */
export class ChatReplyStream {
  private attemptId = ''
  private calls = new Map<number, { id: string; name: string; arguments: string }>()
  private memoryCalls = new Map<number, { id: string; name: string; arguments: string }>()
  private blocked = false
  private completeContent: string | undefined
  private released = ''
  private releasedOffset = 0
  private releasedStreamId = ''
  private releasedLegacyHeader = ''
  private didRelease = false
  private withdrawn = false
  constructor(private readonly options: ChatReplyStreamOptions) {}
  private wrapperField(name: string): ReplyWrapperField | false {
    const names = this.options.wrapperToolName
    if (!(typeof names === 'string' ? name === names : names.includes(name))) return false
    return name === 'execute' ? 'operation' : 'tool_name'
  }
  get visible() { return this.didRelease }
  get offset() { return this.releasedOffset }
  restoreLegacyHeaderForWriter(text: string): string { return this.releasedLegacyHeader + text }
  get currentToolId() { return this.calls.size === 1 ? [...this.calls.values()][0]!.id || null : null }
  get streamId() {
    return this.releasedStreamId || (this.attemptId && this.currentToolId
      ? [this.options.streamIdPrefix, this.attemptId, this.currentToolId].filter(Boolean).join(':') : '')
  }
  private logRefusal(branch: ReplyStreamRefusalBranch, complete: boolean): void {
    console.info('[Chat reply stream] reply_stream_refused', {
      branch, released_chars: this.released.length, complete,
    })
  }
  private refuse(branch: ReplyStreamRefusalBranch, error: unknown = invalid()): false {
    this.blocked = true
    if (this.withdrawn) throw new ProviderVisiblePartialError(error)
    const completed = this.calls.size === 1 && this.completeContent !== undefined
      ? this.options.filterText(this.completeContent) : undefined
    const complete = error instanceof ReplyPrefixError && completed !== undefined && completed.startsWith(this.released)
    if (this.didRelease) this.logRefusal(branch, complete)
    // Only parser refusals can recover completed content. Source/lease/write failures
    // retain their boundary and the existing canonical writer owns persistence.
    if (this.didRelease && error instanceof ReplyPrefixError) {
      throw new ProviderVisiblePartialRecoveryError(complete ? completed! : this.released, error, complete)
    }
    if (this.didRelease || error instanceof ProviderVisiblePartialError) throw new ProviderVisiblePartialError(error)
    return false
  }
  // The gateway assembles every index through [DONE]. Once a reply is visible,
  // feed only its fragments to the single-reply parser, even when calls interleave.
  // assertComplete still receives the entire batch but tolerates memory writes
  // alongside the one visible reply. Its recovery can then use the closed,
  // filtered original content.
  async consumeProviderDelta(delta: ProviderStreamDelta): Promise<boolean> {
    if (this.didRelease && !this.options.leanText && delta.type === 'tool_call' &&
        Number.isSafeInteger(delta.index) && delta.index >= 0 && !this.calls.has(delta.index)) {
      if (delta.name && isChatMemoryWrite(delta.name, 'chat')) {
        const mem = this.memoryCalls.get(delta.index) ?? { id: '', name: '', arguments: '' }
        mem.id += delta.id ?? ''; mem.name += delta.name ?? ''; mem.arguments += delta.arguments ?? ''
        this.memoryCalls.set(delta.index, mem)
      }
      return false
    }
    return this.consume(delta)
  }
  async consume(delta: ProviderStreamDelta): Promise<boolean> {
    if (delta.type === 'start') {
      if (this.didRelease) return this.refuse('start_after_release')
      this.attemptId = delta.attemptId
      this.calls.clear(); this.blocked = false; this.released = ''; this.releasedOffset = 0; this.releasedStreamId = ''
      this.releasedLegacyHeader = ''
      this.completeContent = undefined
      return false
    }
    if (this.options.leanText && delta.type === 'tool_call') return this.refuse('lean_tool_call')
    if (this.options.leanText && delta.type === 'content') {
      // Reuse Unicode/presentation holds and the same release/offset owner.
      // The synthetic identity names this one prose response, never a model tool action.
      delta = { type: 'tool_call', index: 0, arguments: delta.text,
        ...(this.calls.has(0) ? {} : { id: 'lean-answer', name: 'chat_message_create' }) }
    }
    // Ordinary MAIN still ignores provider prose; only the explicit Lean mode reads text.
    if (delta.type !== 'tool_call') return false
    if (!this.attemptId || this.blocked) return this.refuse('no_attempt_or_blocked')
    if (!Number.isSafeInteger(delta.index) || delta.index < 0) return this.refuse('invalid_index')
    const call = this.calls.get(delta.index) ?? { id: '', name: '', arguments: '' }
    if (this.didRelease && this.calls.has(delta.index) && (delta.id || delta.name)) return this.refuse('id_after_release')
    call.id += delta.id ?? ''; call.name += delta.name ?? ''; call.arguments += delta.arguments ?? ''
    this.calls.set(delta.index, call)
    if (this.calls.size !== 1) return this.refuse('second_call')
    const wrapper = this.wrapperField(call.name)
    if (!call.id || (call.name !== 'chat_message_create' && !wrapper)) return false
    let prefix: ReturnType<typeof literalReplyPrefix>
    try {
      if (this.options.leanText) {
        const lean = parseLeanReplyText(call.arguments)
        prefix = { content: lean?.kind === 'answer' ? lean.text : undefined,
          eligible: lean?.kind === 'answer', contentClosed: false, complete: false }
      } else prefix = literalReplyPrefix(call.arguments, wrapper)
    }
    catch (error) {
      if (error instanceof ReplyPrefixError) {
        if (error.completeContent !== undefined) this.completeContent = error.completeContent
        return this.refuse('json_invalid', error)
      }
      throw error
    }
    if (!prefix.eligible || prefix.content === undefined || this.withdrawn) return false
    if (prefix.contentClosed) this.completeContent = prefix.content
    const text = unicodePrefix(prefix.content.trimStart())
    const headerLength = leadingLegacySaraReplyHeaderLength(text, prefix.contentClosed)
    if (headerLength === null) return false
    const header = text.slice(0, headerLength)
    const body = text.slice(headerLength).trimStart()
    // The stream keeps the same text as the writer: a last line that is, or can still become,
    // the historical metadata line stays unreleased until its form is decided.
    const heldTail = trailingHistoricalMetadataHoldLength(body, prefix.contentClosed)
    const visibleBody = heldTail > 0 ? body.slice(0, body.length - heldTail) : body
    if (!this.options.leanText && body.startsWith('{')) return this.refuse('object_content')
    const presented = this.options.filterText(text, headerLength)
    if (this.didRelease && !presented.startsWith(this.released)) {
      // Never append divergent text. The ordinary chat writer can still consume the
      // complete, validated original call after the draft is durably withdrawn.
      if (!this.options.withdrawDraft) return this.refuse('not_prefix')
      // This is a persistence failure. The parser's recoverable prefix is not an answer.
      if (!await this.options.withdrawDraft()) return this.refuse('not_prefix', new UnconfirmedReplyWithdrawal())
      this.withdrawn = true
      return false
    }
    const settled = prefix.contentClosed ? visibleBody.length : unsettledQuoteOffset(visibleBody)
    let rawCandidate = publicPrefix(visibleBody).slice(0, settled).trimEnd()
    let candidate = rawCandidate ? this.options.filterText(header + rawCandidate, headerLength) : ''
    // A boundary can split a multi-word presentation unit (e.g. resource observation).
    // Trim just that unresolved token; a later fragment can admit the complete filtered unit.
    while (rawCandidate && !presented.startsWith(candidate)) {
      const boundary = rawCandidate.search(/\s+\S*$/u)
      rawCandidate = boundary < 0 ? '' : rawCandidate.slice(0, boundary)
      candidate = rawCandidate ? this.options.filterText(header + rawCandidate, headerLength) : ''
    }
    if (!candidate.startsWith(this.released)) return false
    const content = candidate.slice(this.released.length)
    if (!content || !this.streamId) return false
    try { await this.options.beforeRelease() }
    catch (error) { if (this.didRelease) throw new ProviderVisiblePartialError(error); throw error }
    const advance = () => {
      this.released = candidate; this.releasedOffset = Array.from(candidate).length
      this.releasedLegacyHeader = header
      this.releasedStreamId = this.streamId; this.didRelease = true
    }
    let published: boolean
    try { published = await this.options.release({ streamId: this.streamId, offset: this.offset, content }) }
    catch (error) {
      if (error instanceof ProviderVisiblePartialError) advance()
      if (this.didRelease) throw new ProviderVisiblePartialError(error)
      throw error
    }
    if (published) advance()
    return published === true
  }
  assertComplete(toolCalls: readonly ChatReplyStreamToolCall[], outputLimit = false): void {
    if (!this.didRelease) return // The ordinary complete writer remains the sole validation owner.
    const call = [...this.calls.values()][0]
    const replyCalls = toolCalls.filter(tc => !isChatMemoryWrite(tc.name, 'chat'))
    const final = replyCalls[0]
    if (outputLimit || this.blocked || this.calls.size !== 1 || replyCalls.length !== 1 || !call || !final ||
        final.validationError || final.id !== call.id || final.name !== call.name) { this.refuse('final_incomplete'); return }
    try {
      const raw = call.arguments
      const wrapper = this.wrapperField(call.name)
      const prefix = literalReplyPrefix(raw, wrapper)
      if (!prefix.complete || !prefix.eligible) throw invalid()
      JSON.parse(raw) // Native tool arguments remain strict.
      const wireArguments = chatReplyStreamArguments(final)
      const supplied = typeof wireArguments === 'string' ? JSON.parse(wireArguments) : wireArguments
      const root = record(supplied)
      const payload = wrapper
        ? root?.[wrapper] === 'chat_message_create' ? record(root.arguments) : null : root
      const content = payload?.content
      if (typeof content !== 'string' || content !== prefix.content ||
          unicodePrefix(content) !== content ||
          (!this.withdrawn && !this.options.filterText(content.trimStart()).startsWith(this.released))) throw invalid()
    } catch (error) { this.refuse('final_mismatch', error) }
  }
  assertAnswerComplete(text: string): void {
    if (!this.options.leanText) throw invalid()
    if (!this.didRelease) return // Unmarked complete text is committed by the normal final writer.
    const call = this.calls.get(0)
    const final = call ? parseLeanReplyText(call.arguments, true) : null
    if (this.blocked || this.calls.size !== 1 ||
        !this.options.filterText(text.trimStart()).startsWith(this.released)) {
      this.refuse('final_incomplete'); return
    }
    if (final?.kind !== 'answer' || final.text !== text) this.logRefusal('final_mismatch', true)
  }
}
