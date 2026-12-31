import { createHash } from 'node:crypto'

type RepairOptions = {
  commaClosesOnlyBeforeValue?: boolean
  allowMixedEscapedQuotes?: boolean
  lowQuoteClosers?: boolean
  /** Optional root members of the actual offered contract, never inferred from the arguments. */
  optionalRootFields?: readonly string[]
}

export type ToolArgumentSyntaxEdit = {
  kind: string
  /** Index in the original malformed string; no authored text is copied into the audit. */
  offset: number
  offsetUnit: 'utf16_code_unit'
  inserted?: string
  removedLength?: number
}

type SyntaxCandidate = {
  value: Record<string, unknown>
  kinds: string[]
  appliedEdits: ToolArgumentSyntaxEdit[]
}

/** The existing syntax parser also rejects duplicate keys before JSON.parse can discard them. */
function parseSyntaxCandidate(raw: string, options: RepairOptions): SyntaxCandidate | null {
  let at = 0
  const kinds = new Set<string>()
  const appliedEdits: ToolArgumentSyntaxEdit[] = []
  const edit = (kind: string, offset: number, inserted?: string, removedLength?: number) => {
    kinds.add(kind)
    appliedEdits.push({ kind, offset, offsetUnit: 'utf16_code_unit',
      ...(inserted === undefined ? {} : { inserted }), ...(removedLength === undefined ? {} : { removedLength }) })
  }
  const fail = (): never => { throw new Error('JSON_SYNTAX_REPAIR_REFUSED') }
  const whitespace = () => { while (/[ \t\r\n]/u.test(raw.charAt(at)) && at < raw.length) at++ }
  function string(key = false): string {
    if (raw[at++] !== '"') return fail()
    let result = '"', escapedQuotes = 0, openLow = 0
    while (at < raw.length) {
      const char = raw[at++]!
      if (char === '\\') {
        const escape = raw[at++]
        if (escape === 'u') {
          const digits = raw.slice(at, at + 4)
          if (!/^[\da-f]{4}$/iu.test(digits)) return fail()
          result += '\\u' + digits; at += 4
        } else if (escape && '"\\/bfnrt'.includes(escape)) result += '\\' + escape
        else return fail()
      } else if (char === '"') {
        let next = at
        while (/[ \t\r\n]/u.test(raw.charAt(next)) && next < raw.length) next++
        const closesLowQuote = openLow > 0 && !key
        let commaCloses = raw[next] === ','
        if (commaCloses && (options.commaClosesOnlyBeforeValue || closesLowQuote)) {
          let afterComma = next + 1
          while (afterComma < raw.length && /[ \t\r\n]/u.test(raw[afterComma]!)) afterComma++
          commaCloses = ['\"', '{', '['].includes(raw[afterComma] ?? '')
        }
        if (key || next === raw.length || '}]'.includes(raw[next]!) || commaCloses) {
          if (!options.allowMixedEscapedQuotes && escapedQuotes % 2) return fail() // Could instead be a missing string terminator.
          return result + '"'
        }
        // A quote followed by ordinary string text cannot close a JSON value.
        result += '\\"'
        if (closesLowQuote) {
          openLow--
          edit('unescaped_quote_closing_low_quote', at - 1, '\\')
        } else {
          escapedQuotes++
          edit('unescaped_quote', at - 1, '\\')
        }
      } else if (char.charCodeAt(0) < 32) {
        if (key) return fail()
        const escaped = JSON.stringify(char).slice(1, -1)
        result += escaped; edit('unescaped_control_character', at - 1, escaped, 1)
      } else {
        if (options.lowQuoteClosers) {
          if (char === '„') openLow++
          else if (char === '“' && openLow > 0) openLow--
        }
        result += char
      }
    }
    // Never invent a string suffix or claim its partial text is complete.
    return fail()
  }
  function value(depth = 0): string {
    if (depth > 128) return fail()
    whitespace()
    if (raw[at] === '"') return string()
    if (raw[at] === '{' || raw[at] === '[') {
      const object = raw[at++] === '{', closing = object ? '}' : ']'
      let result = object ? '{' : '['
      const keys = new Set<string>()
      whitespace()
      if (raw[at] === closing) { at++; return result + closing }
      if (at === raw.length) return fail() // No authored value: do not invent an empty container.
      for (;;) {
        if (object) {
          const encoded = string(true), key = JSON.parse(encoded)
          if (keys.has(key)) return fail()
          keys.add(key); result += encoded; whitespace()
          if (raw[at++] !== ':') return fail()
          result += ':'
        }
        result += value(depth + 1); whitespace()
        if (at === raw.length) { edit('unclosed_brackets', at, closing); return result + closing }
        if (raw[at] === closing) { at++; return result + closing }
        const comma = at
        if (raw[at++] !== ',') return fail()
        whitespace()
        if (raw[at] === closing) { at++; edit('trailing_comma', comma, undefined, 1); return result + closing }
        if (at === raw.length) return fail() // An unknown next value cannot be invented.
        result += ','
      }
    }
    const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(raw.slice(at))?.[0]
    if (!token) return fail()
    at += token.length
    return token
  }
  try {
    const repaired = value(); whitespace()
    if (at !== raw.length) return null
    const parsed: unknown = JSON.parse(repaired)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return { value: parsed as Record<string, unknown>, kinds: [...kinds], appliedEdits }
  } catch { return null }
}

/**
 * Inspect commas outside strings. A new candidate closes exactly the one nested root value;
 * every member after that value must be a declared optional root member. Strict parsing of
 * the whole proposed string forbids inventing a value, another closer or an unknown suffix.
 */
function optionalRootCloserCandidates(raw: string, fields: readonly string[]): SyntaxCandidate[] {
  const optional = new Set(fields)
  if (!optional.size) return []
  const stack: string[] = [], candidates: SyntaxCandidate[] = []
  let inString = false, escaped = false
  for (let at = 0; at < raw.length; at++) {
    const char = raw[at]!
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{' || char === '[') { stack.push(char); continue }
    if (char === '}' || char === ']') {
      // The omitted closer can make the remaining original suffix mismatched. Candidates
      // already proved as complete strict JSON remain usable; do not scan beyond that point.
      if (stack.pop() !== (char === '}' ? '{' : '[')) return candidates
      continue
    }
    if (char !== ',' || stack.length !== 2 || stack[0] !== '{') continue
    const tail = raw.slice(at + 1), keyMatch = /^\s*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*")\s*:/.exec(tail)
    if (!keyMatch) continue
    let key: unknown
    try { key = JSON.parse(keyMatch[1]!) } catch { continue }
    if (typeof key !== 'string' || !optional.has(key)) continue
    const closer = stack[1] === '{' ? '}' : ']'
    const proposed = raw.slice(0, at) + closer + raw.slice(at)
    try {
      // These candidates insert one closer only; they do not combine other syntax guesses.
      JSON.parse(proposed)
      const candidate = parseSyntaxCandidate(proposed, {})
      if (!candidate || candidate.kinds.length) continue
      const prefix = parseSyntaxCandidate(raw.slice(0, at) + closer + '}', {})
      if (!prefix || prefix.kinds.length) continue
      const before = Object.keys(prefix.value), after = Object.keys(candidate.value)
      const nested = prefix.value[before[before.length - 1]!]
      if (!nested || typeof nested !== 'object' || !Object.keys(nested).length) continue
      if (before.some((field, i) => after[i] !== field) || !after.slice(before.length).length ||
          after.slice(before.length).some(field => !optional.has(field))) continue
      candidates.push({ value: candidate.value, kinds: ['missing_closer_before_optional_root_field'],
        appliedEdits: [{ kind: 'missing_closer_before_optional_root_field', offset: at,
          offsetUnit: 'utf16_code_unit', inserted: closer }] })
    } catch { /* This location cannot produce one complete unchanged-values call. */ }
  }
  return candidates
}

/** Syntax only. No new values, keys, coercions, schema defaults or provider calls. */
export function repairToolArgumentsJson(raw: string, validate: (value: Record<string, unknown>) => boolean,
  options: RepairOptions = {}): (SyntaxCandidate & {
    originalArgsHash: string
    candidateCount: number
    validCandidateCount: number
  }) | null {
  // A repair work bound, never a limit on valid arguments or on access to their originals.
  if (Buffer.byteLength(raw, 'utf8') > 64 * 1024) return null
  try { JSON.parse(raw); return null } catch { /* Only malformed JSON can enter. */ }
  const legacy = parseSyntaxCandidate(raw, options)
  const lowQuote = parseSyntaxCandidate(raw, { ...options, lowQuoteClosers: true })
  // Keep the existing audit when both candidates produce the same value.
  const candidates = [...(lowQuote?.kinds.length ? [lowQuote] : []),
    ...(legacy?.kinds.length ? [legacy] : []),
    ...optionalRootCloserCandidates(raw, options.optionalRootFields ?? [])]
  const distinct = new Map<string, SyntaxCandidate>()
  for (const candidate of candidates) distinct.set(JSON.stringify(candidate.value), candidate)
  const valid: SyntaxCandidate[] = []
  // No first-match admission: a different valid interpretation makes the repair ambiguous.
  for (const candidate of distinct.values()) {
    try { if (validate(candidate.value)) valid.push(candidate) }
    catch { return null }
  }
  if (valid.length !== 1) return null
  return { ...valid[0]!, originalArgsHash: createHash('sha256').update(raw, 'utf8').digest('hex'),
    candidateCount: distinct.size, validCandidateCount: valid.length }
}
