/**
 * PLAT-101 narrow SQL guard for plugin-declared migration SQL (MVP, project rule 4 deferral).
 *
 * What it prevents. Core applies plugin DDL as `sara_app` with `SET LOCAL ROLE plugin_o_<suffix>`
 * (decision D-A) and runs plugin DML as `plugin_r_<suffix>`. `sara_app` is a SET-member of EVERY
 * installation role, and role switches are authorized against the session user, so plugin SQL that
 * reaches any of the following would leave its installation's identity or tenant context for the
 * rest of the transaction (measured on the disposable Schema V1 cluster by
 * scripts/db-v1/plugin-installation-storage-template-proof.mjs):
 *   - `SET [LOCAL|SESSION] ROLE ...`, `SET role TO/= ...`, `RESET ROLE`
 *   - `SET [LOCAL|SESSION] SESSION AUTHORIZATION ...`, `SET session_authorization ...`,
 *     `RESET SESSION AUTHORIZATION`
 *   - `SET/RESET app.tenant_id`, `RESET ALL`, `DISCARD ALL` (the last two clear `app.tenant_id`
 *     and, for DISCARD, the role)
 *   - `set_config(...)` whose target is `role`, `session_authorization` or `app.tenant_id`, or
 *     whose target is not a plain string literal (it cannot be proven harmless, so it is refused)
 *   - any procedural or code-loading entry point, regardless of its arguments (project rule 4:
 *     plugin migrations need tables, indexes, sequences and constraints, never procedural code):
 *     `DO`, `EXECUTE` (PL/pgSQL or prepared), `PREPARE`, `CALL`, `LOAD`, `COPY ... PROGRAM`,
 *     `CREATE [OR REPLACE] FUNCTION/PROCEDURE/[CONSTRAINT] TRIGGER/EVENT TRIGGER/RULE/AGGREGATE/
 *     OPERATOR/CAST/LANGUAGE/EXTENSION/TRANSFORM`, and calls to `set_config`, `dblink*`, `lo_*`,
 *     `pg_read_*file`, and the builtins that execute a query string (`query_to_xml*`,
 *     `cursor_to_xml*`, `ts_stat`).
 * The scan is token-based, not text-based: comments (`--`, nested block comments) are removed,
 * keywords and unquoted identifiers are case-folded, quoted identifiers (`"role"`, `U&"..."`) and
 * string forms (`'...'`, `E'...'`, `U&'...' UESCAPE`, `$tag$...$tag$`) are decoded, so `SET/**\/ROLE`,
 * `set_config(E'\x72ole', ...)` or `SET "app"."tenant_id"` are caught. The content of every string
 * literal is scanned again for the literal escapes above (bounded depth). An update SET-list
 * (`UPDATE t SET role = ...`, `ON CONFLICT DO UPDATE SET role = ...`) is a column assignment and
 * is allowed. Unterminated strings, identifiers or comments are refused (fail closed).
 *
 * Why refusing procedural entry points closes run-time assembly: the literal checks only see
 * literal text, so `DO $$ BEGIN EXECUTE 'SET ' || 'ROLE plugin_o_<other>'; END $$` or a
 * `format()`/`chr()` payload would escape at run time -- and because sara_app is a SET-member of
 * every installation role, that escape reaches OTHER installations, before any catalog check
 * runs. With no DO, EXECUTE, function, procedure, trigger, rule or query-executing builtin
 * accepted, plugin SQL has no statement that turns a computed string into SQL.
 *
 * What it does NOT prevent (accepted residual risk for internal/verified plugins only, decision
 * D-D; the design record lists the same set):
 *   - A query-executing builtin or extension function that is not on the enumerated list above
 *     (the list is by name, not by capability). Core installs no such extension for plugins, and
 *     plugin roles cannot create extensions.
 *   - Privilege-widening statements that are not role/tenant escapes by name: `GRANT ... TO
 *     PUBLIC`, `ALTER DEFAULT PRIVILEGES`, cross-schema references, other object kinds. The
 *     catalog postflight (S3) and evaluateInstallationStorageFacts reject those by the resulting
 *     catalog shape, not by this guard.
 *   - Any spelling PostgreSQL accepts that this lexer does not model (for example a non-default
 *     `standard_conforming_strings = off`, which Core does not use). Statement-start rules
 *     (DO, CALL, PREPARE, LOAD, COPY) key on the first token after `;`.
 *   - It is not a parser: it cannot classify DDL versus DML, resolve identifiers against the
 *     catalog, or keep a statement inside its own schema.
 *
 * When it is no longer enough: replace it with the full SQL policy kernel (pinned libpg-query
 * WASM, separate DDL and DML allowlist profiles, catalog-bound relation resolution; decision D-E)
 * BEFORE THE FIRST THIRD-PARTY PLUGIN is admitted. That is the same trigger as D-D's dedicated
 * `sara_plugin_broker` session identity.
 */

export type SqlGuardRule =
  | 'set-role'
  | 'reset-role'
  | 'session-authorization'
  | 'tenant-context'
  | 'reset-all'
  | 'discard-all'
  | 'set-config-target'
  | 'set-config-dynamic'
  | 'procedural-code'
  | 'forbidden-statement'
  | 'forbidden-function'
  | 'transaction-control'
  | 'copy'
  | 'dml-shape'
  | 'dml-write-in-read'
  | 'foreign-reference'
  | 'unparseable'

export interface SqlGuardViolation {
  readonly rule: SqlGuardRule
  /** Byte offset in the scanned text (of the outermost literal for nested findings). */
  readonly offset: number
  /** Nesting depth: 0 for plugin SQL itself, 1+ for SQL inside string literals. */
  readonly depth: number
  readonly detail: string
}

export class PluginSqlGuardError extends Error {
  readonly code = 'PLUGIN_SQL_GUARD_REFUSED'
  readonly violations: readonly SqlGuardViolation[]

  constructor(violations: readonly SqlGuardViolation[]) {
    super(
      `plugin SQL refused by the narrow SQL guard: ${violations
        .map((violation) => `${violation.rule} (${violation.detail})`)
        .join('; ')}`
    )
    this.name = 'PluginSqlGuardError'
    this.violations = violations
  }
}

type TokenKind = 'word' | 'identifier' | 'string' | 'number' | 'punct' | 'parameter'

interface Token {
  readonly kind: TokenKind
  /** Case-folded for words; decoded for quoted identifiers and strings. */
  readonly value: string
  readonly offset: number
}

class SqlLexError extends Error {
  constructor(
    message: string,
    readonly offset: number
  ) {
    super(message)
  }
}

const MAX_NESTED_DEPTH = 4
const BLOCKED_SETTINGS = new Set(['role', 'session_authorization', 'app.tenant_id'])
const SESSION_AUTHORIZATION_SETTING = 'session_authorization'
const NAMED_OBJECT_KEYWORDS = new Set([
  'role',
  'user',
  'group',
  'database',
  'function',
  'procedure',
  'routine',
  'table',
  'schema',
])

const isIdentifierStart = (char: string): boolean => /[A-Za-z_\u0080-￿]/u.test(char)
const isIdentifierPart = (char: string): boolean => /[A-Za-z0-9_$\u0080-￿]/u.test(char)

const decodeCodePoint = (hex: string, offset: number): string => {
  const codePoint = Number.parseInt(hex, 16)
  if (!Number.isFinite(codePoint) || codePoint > 0x10ffff) {
    throw new SqlLexError('invalid Unicode escape', offset)
  }
  return String.fromCodePoint(codePoint)
}

/** Decode the body of a U&'...' / U&"..." literal with the given escape character. */
const decodeUnicodeEscapes = (body: string, escape: string, offset: number): string => {
  let result = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char !== escape) {
      result += char
      continue
    }
    const next = body[index + 1]
    if (next === escape) {
      result += escape
      index += 1
    } else if (next === '+' && /^[0-9A-Fa-f]{6}$/u.test(body.slice(index + 2, index + 8))) {
      result += decodeCodePoint(body.slice(index + 2, index + 8), offset)
      index += 7
    } else if (/^[0-9A-Fa-f]{4}$/u.test(body.slice(index + 1, index + 5))) {
      result += decodeCodePoint(body.slice(index + 1, index + 5), offset)
      index += 4
    } else {
      throw new SqlLexError('invalid Unicode escape', offset)
    }
  }
  return result
}

/** Decode the body of an E'...' literal (backslash escapes). */
const decodeEscapeString = (body: string): string =>
  body.replace(
    /\\(x[0-9A-Fa-f]{1,2}|[0-7]{1,3}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/gsu,
    (_match, escape: string) => {
      const head = escape[0]
      if (head === 'x') return String.fromCharCode(Number.parseInt(escape.slice(1), 16))
      if (/[0-7]/u.test(head)) return String.fromCharCode(Number.parseInt(escape, 8))
      if (head === 'u' || head === 'U') {
        const codePoint = Number.parseInt(escape.slice(1), 16)
        return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : ''
      }
      return { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[head] ?? head
    }
  )

/** Read a single-quoted body starting after the opening quote; returns [body, endIndex]. */
const readQuoted = (
  sql: string,
  start: number,
  quote: string,
  backslashEscapes: boolean
): [string, number] => {
  let body = ''
  let index = start
  while (index < sql.length) {
    const char = sql[index]
    if (backslashEscapes && char === '\\') {
      body += sql.slice(index, index + 2)
      index += 2
      continue
    }
    if (char === quote) {
      if (sql[index + 1] === quote) {
        body += quote
        index += 2
        continue
      }
      return [body, index + 1]
    }
    body += char
    index += 1
  }
  throw new SqlLexError(`unterminated ${quote === '"' ? 'quoted identifier' : 'string'}`, start - 1)
}

/** Optional `UESCAPE 'c'` after a U& literal. Returns [escapeChar, nextIndex]. */
const readUescape = (sql: string, index: number): [string, number] => {
  const match = /^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*uescape\s*'([^'])'/iu.exec(sql.slice(index))
  if (!match) return ['\\', index]
  const escape = match[2]
  if (/[0-9A-Fa-f+'"\s]/u.test(escape)) throw new SqlLexError('invalid UESCAPE character', index)
  return [escape, index + match[0].length]
}

const skipBlockComment = (sql: string, start: number): number => {
  let depth = 1
  let index = start + 2
  while (index < sql.length) {
    if (sql.startsWith('/*', index)) {
      depth += 1
      index += 2
    } else if (sql.startsWith('*/', index)) {
      depth -= 1
      index += 2
      if (depth === 0) return index
    } else {
      index += 1
    }
  }
  throw new SqlLexError('unterminated block comment', start)
}

const tokenize = (sql: string): Token[] => {
  const tokens: Token[] = []
  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    const offset = index
    if (/\s/u.test(char)) {
      index += 1
    } else if (sql.startsWith('--', index)) {
      const end = sql.indexOf('\n', index)
      index = end === -1 ? sql.length : end + 1
    } else if (sql.startsWith('/*', index)) {
      index = skipBlockComment(sql, index)
    } else if (/^[Uu]&'/u.test(sql.slice(index, index + 3))) {
      const [body, end] = readQuoted(sql, index + 3, "'", false)
      const [escape, next] = readUescape(sql, end)
      tokens.push({ kind: 'string', value: decodeUnicodeEscapes(body, escape, offset), offset })
      index = next
    } else if (/^[Uu]&"/u.test(sql.slice(index, index + 3))) {
      const [body, end] = readQuoted(sql, index + 3, '"', false)
      const [escape, next] = readUescape(sql, end)
      tokens.push({ kind: 'identifier', value: decodeUnicodeEscapes(body, escape, offset), offset })
      index = next
    } else if (/^[Ee]'/u.test(sql.slice(index, index + 2))) {
      const [body, end] = readQuoted(sql, index + 2, "'", true)
      tokens.push({ kind: 'string', value: decodeEscapeString(body), offset })
      index = end
    } else if (/^[BbXxNn]'/u.test(sql.slice(index, index + 2))) {
      const [body, end] = readQuoted(sql, index + 2, "'", false)
      tokens.push({ kind: 'string', value: body, offset })
      index = end
    } else if (char === "'") {
      const [body, end] = readQuoted(sql, index + 1, "'", false)
      tokens.push({ kind: 'string', value: body, offset })
      index = end
    } else if (char === '"') {
      const [body, end] = readQuoted(sql, index + 1, '"', false)
      tokens.push({ kind: 'identifier', value: body, offset })
      index = end
    } else if (char === '$') {
      const tag = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/u.exec(sql.slice(index))
      if (tag) {
        const delimiter = tag[0]
        const bodyStart = index + delimiter.length
        const end = sql.indexOf(delimiter, bodyStart)
        if (end === -1) throw new SqlLexError('unterminated dollar-quoted string', offset)
        tokens.push({ kind: 'string', value: sql.slice(bodyStart, end), offset })
        index = end + delimiter.length
      } else {
        const parameter = /^\$[0-9]+/u.exec(sql.slice(index))
        tokens.push({ kind: 'parameter', value: parameter?.[0] ?? '$', offset })
        index += parameter?.[0].length ?? 1
      }
    } else if (isIdentifierStart(char)) {
      let end = index + 1
      while (end < sql.length && isIdentifierPart(sql[end])) end += 1
      tokens.push({ kind: 'word', value: sql.slice(index, end).toLowerCase(), offset })
      index = end
    } else if (/[0-9]/u.test(char) || (char === '.' && /[0-9]/u.test(sql[index + 1] ?? ''))) {
      const number = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?|^[0-9]+\.?/u.exec(sql.slice(index))
      const length = number?.[0].length ?? 1
      tokens.push({ kind: 'number', value: sql.slice(index, index + length), offset })
      index += length
    } else if (sql.startsWith('::', index)) {
      tokens.push({ kind: 'punct', value: '::', offset })
      index += 2
    } else {
      tokens.push({ kind: 'punct', value: char, offset })
      index += 1
    }
  }
  return tokens
}

const isName = (token: Token | undefined): token is Token =>
  token !== undefined && (token.kind === 'word' || token.kind === 'identifier')

/** GUC names compare case-insensitively in PostgreSQL, quoted or not. */
const nameValue = (token: Token): string => token.value.toLowerCase()

/** Read a possibly qualified name (`a`, `a.b`, `"a"."b"`) at index; returns [name, nextIndex]. */
const readQualifiedName = (tokens: readonly Token[], index: number): [string, number] | null => {
  if (!isName(tokens[index])) return null
  const parts = [nameValue(tokens[index])]
  let next = index + 1
  while (
    tokens[next]?.value === '.' &&
    tokens[next]?.kind === 'punct' &&
    isName(tokens[next + 1])
  ) {
    parts.push(nameValue(tokens[next + 1]))
    next += 2
  }
  return [parts.join('.'), next]
}

/**
 * True when the SET at `index` opens an UPDATE's SET-list: walking back over the target name,
 * alias and ONLY/AS reaches the UPDATE keyword (`UPDATE [ONLY] t [AS a] SET`, `DO UPDATE SET`).
 */
const isUpdateSetList = (tokens: readonly Token[], index: number): boolean => {
  for (let back = index - 1, steps = 0; back >= 0 && steps < 8; back -= 1, steps += 1) {
    const token = tokens[back]
    if (token.kind === 'word' && token.value === 'update') {
      // `ALTER ROLE update SET role ...` names an object called "update"; it is no SET-list.
      const before = tokens[back - 1]
      return !(before?.kind === 'word' && NAMED_OBJECT_KEYWORDS.has(before.value))
    }
    const traversable =
      (token.kind === 'punct' && (token.value === '.' || token.value === '*')) || isName(token)
    if (!traversable) return false
  }
  return false
}

const scanSetConfig = (
  tokens: readonly Token[],
  index: number,
  report: (rule: SqlGuardRule, token: Token, detail: string) => void
): void => {
  // Collect the first argument's tokens up to the first depth-0 comma or the closing paren.
  const argument: Token[] = []
  let depth = 0
  for (let cursor = index; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor]
    if (token.kind === 'punct' && token.value === '(') depth += 1
    if (token.kind === 'punct' && token.value === ')') {
      if (depth === 0) break
      depth -= 1
    }
    if (token.kind === 'punct' && token.value === ',' && depth === 0) break
    argument.push(token)
  }
  const [first, ...rest] = argument
  const castOnly =
    rest.length === 0 ||
    (rest.length === 2 &&
      rest[0].value === '::' &&
      isName(rest[1]) &&
      ['text', 'varchar', 'name'].includes(nameValue(rest[1])))
  if (first?.kind !== 'string' || !castOnly) {
    report(
      'set-config-dynamic',
      tokens[index - 2],
      'set_config target is not a plain string literal'
    )
    return
  }
  const target = first.value.trim().toLowerCase()
  if (BLOCKED_SETTINGS.has(target)) {
    report('set-config-target', first, `set_config(${JSON.stringify(target)}, ...)`)
  }
}

const scanTokens = (
  tokens: readonly Token[],
  report: (rule: SqlGuardRule, token: Token, detail: string) => void
): void => {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind !== 'word' && token.kind !== 'identifier') continue
    const word = nameValue(token)

    if (token.kind === 'word' && word === 'set' && !isUpdateSetList(tokens, index)) {
      let cursor = index + 1
      if (tokens[cursor]?.kind === 'word' && ['local', 'session'].includes(tokens[cursor].value)) {
        const modifier = tokens[cursor].value
        const after = tokens[cursor + 1]
        // `SET SESSION AUTHORIZATION` versus `SET SESSION <name>`.
        if (
          !(modifier === 'session' && after?.kind === 'word' && after.value === 'authorization')
        ) {
          cursor += 1
        }
      }
      const head = tokens[cursor]
      if (
        head?.kind === 'word' &&
        head.value === 'session' &&
        tokens[cursor + 1]?.value === 'authorization'
      ) {
        report('session-authorization', token, 'SET SESSION AUTHORIZATION')
        continue
      }
      const name = readQualifiedName(tokens, cursor)
      if (name !== null) {
        const [setting] = name
        if (setting === 'role') report('set-role', token, 'SET ROLE')
        else if (setting === SESSION_AUTHORIZATION_SETTING) {
          report('session-authorization', token, 'SET session_authorization')
        } else if (setting === 'app.tenant_id') report('tenant-context', token, 'SET app.tenant_id')
      }
      continue
    }

    if (token.kind === 'word' && word === 'reset') {
      const head = tokens[index + 1]
      if (head?.kind === 'word' && head.value === 'all') {
        report('reset-all', token, 'RESET ALL')
        continue
      }
      if (
        head?.kind === 'word' &&
        head.value === 'session' &&
        tokens[index + 2]?.value === 'authorization'
      ) {
        report('session-authorization', token, 'RESET SESSION AUTHORIZATION')
        continue
      }
      const name = readQualifiedName(tokens, index + 1)
      if (name !== null) {
        const [setting] = name
        if (setting === 'role') report('reset-role', token, 'RESET ROLE')
        else if (setting === SESSION_AUTHORIZATION_SETTING) {
          report('session-authorization', token, 'RESET session_authorization')
        } else if (setting === 'app.tenant_id')
          report('tenant-context', token, 'RESET app.tenant_id')
      }
      continue
    }

    if (token.kind === 'word' && word === 'discard') {
      const head = tokens[index + 1]
      if (head?.kind === 'word' && head.value === 'all') report('discard-all', token, 'DISCARD ALL')
      continue
    }

    if (
      word === 'set_config' &&
      tokens[index + 1]?.kind === 'punct' &&
      tokens[index + 1].value === '('
    ) {
      scanSetConfig(tokens, index + 2, (rule, found, detail) =>
        report(rule, found ?? token, detail)
      )
    }
  }
}

const PROCEDURAL_OBJECTS = new Set(['function', 'procedure', 'trigger', 'rule'])
const FORBIDDEN_OBJECTS = new Set([
  'aggregate',
  'operator',
  'cast',
  'language',
  'extension',
  'transform',
])
const CREATE_MODIFIERS = new Set(['or', 'replace', 'constraint', 'trusted', 'procedural'])
const FORBIDDEN_FUNCTIONS = new Set([
  'set_config',
  'ts_stat',
  'pg_read_file',
  'pg_read_binary_file',
])
const FORBIDDEN_FUNCTION_PREFIXES = ['dblink', 'lo_', 'pg_read_', 'query_to_xml', 'cursor_to_xml']

const isForbiddenFunction = (name: string): boolean =>
  FORBIDDEN_FUNCTIONS.has(name) ||
  FORBIDDEN_FUNCTION_PREFIXES.some((prefix) => name.startsWith(prefix))

/**
 * Plugin-SQL-only rules (depth 0): refuse every procedural or code-loading entry point outright,
 * whatever its arguments. String contents are not subject to these rules; the statements that
 * would execute them are refused here.
 */
const scanStatements = (
  tokens: readonly Token[],
  report: (rule: SqlGuardRule, token: Token, detail: string) => void
): void => {
  let statementStart = true
  let statementHead: string | null = null
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind === 'punct' && token.value === ';') {
      statementStart = true
      statementHead = null
      continue
    }
    const atStart = statementStart
    statementStart = false
    if (token.kind === 'word') {
      const word = token.value
      if (atStart) {
        statementHead = word
        if (word === 'do') report('procedural-code', token, 'DO block')
        else if (word === 'call') report('procedural-code', token, 'CALL')
        else if (word === 'prepare') report('procedural-code', token, 'PREPARE')
        else if (word === 'load') report('forbidden-statement', token, 'LOAD')
      }
      if (word === 'execute') report('procedural-code', token, 'EXECUTE')
      if (word === 'program' && statementHead === 'copy') {
        report('forbidden-statement', token, 'COPY ... PROGRAM')
      }
      if (word === 'create') {
        let cursor = index + 1
        while (tokens[cursor]?.kind === 'word' && CREATE_MODIFIERS.has(tokens[cursor].value)) {
          cursor += 1
        }
        const object = tokens[cursor]
        if (object?.kind === 'word') {
          if (object.value === 'event' && tokens[cursor + 1]?.value === 'trigger') {
            report('procedural-code', token, 'CREATE EVENT TRIGGER')
          } else if (PROCEDURAL_OBJECTS.has(object.value)) {
            report('procedural-code', token, `CREATE ${object.value.toUpperCase()}`)
          } else if (FORBIDDEN_OBJECTS.has(object.value)) {
            report('forbidden-statement', token, `CREATE ${object.value.toUpperCase()}`)
          }
        }
      }
    }
    if (
      isName(token) &&
      tokens[index + 1]?.kind === 'punct' &&
      tokens[index + 1].value === '(' &&
      isForbiddenFunction(nameValue(token))
    ) {
      report('forbidden-function', token, `${nameValue(token)}(...)`)
    }
  }
}

/**
 * Fallback for a string literal whose content does not lex as SQL (prose with an apostrophe, a
 * fragment of a larger statement): a conservative keyword match over the comment-stripped,
 * whitespace-collapsed text. It can only add refusals, never remove one.
 */
const ESCAPE_KEYWORDS =
  /\b(?:set|reset)\s+(?:(?:local|session)\s+)?(?:role|session\s+authorization|session_authorization|all|"?app"?\s*\.\s*"?tenant_id"?)\b|\bdiscard\s+all\b|\bset_config\s*\(/u

const containsEscapeKeyword = (text: string): boolean =>
  ESCAPE_KEYWORDS.test(
    text
      .replace(/\/\*[\s\S]*?\*\//gu, ' ')
      .replace(/--[^\n]*/gu, ' ')
      .replace(/\s+/gu, ' ')
      .toLowerCase()
  )

const scan = (
  sql: string,
  depth: number,
  baseOffset: number,
  violations: SqlGuardViolation[]
): void => {
  let tokens: Token[]
  try {
    tokens = tokenize(sql)
  } catch (error) {
    if (!(error instanceof SqlLexError)) throw error
    if (depth === 0) {
      violations.push({ rule: 'unparseable', offset: error.offset, depth, detail: error.message })
    } else if (containsEscapeKeyword(sql)) {
      violations.push({
        rule: 'unparseable',
        offset: baseOffset,
        depth,
        detail: 'a string literal that is not SQL contains a role or tenant escape keyword',
      })
    }
    return
  }
  const report = (rule: SqlGuardRule, token: Token, detail: string): void => {
    violations.push({ rule, offset: depth === 0 ? token.offset : baseOffset, depth, detail })
  }
  if (depth === 0) scanStatements(tokens, report)
  scanTokens(tokens, report)
  if (depth >= MAX_NESTED_DEPTH) return
  for (const token of tokens) {
    if (token.kind !== 'string' || token.value.length === 0) continue
    // A data string that is not SQL (an apostrophe in prose) is not a finding by itself; only a
    // recognized escape inside it is (see containsEscapeKeyword).
    scan(token.value, depth + 1, depth === 0 ? token.offset : baseOffset, violations)
  }
}

/** Every role/tenant escape the narrow guard recognizes in one plugin SQL text. */
export function findPluginSqlGuardViolations(sql: string): SqlGuardViolation[] {
  if (typeof sql !== 'string') throw new TypeError('plugin SQL must be a string')
  const violations: SqlGuardViolation[] = []
  scan(sql, 0, 0, violations)
  return violations
}

/** Throws PluginSqlGuardError when the text contains any recognized escape. */
export function assertPluginSqlGuardAllows(sql: string): void {
  const violations = findPluginSqlGuardViolations(sql)
  if (violations.length > 0) throw new PluginSqlGuardError(violations)
}

/**
 * Statement-shape rules that apply to a plugin MIGRATION only (PLAT-101 S3), on top of the guard
 * above. The installation service runs one migration inside its own transaction together with the
 * hardening, the catalog postflight and the ledger row; these rules keep the migration text from
 * breaking that unit.
 *
 *   - `transaction-control`: `BEGIN`, `START`, `COMMIT`, `END`, `ROLLBACK`, `ABORT`, `SAVEPOINT`,
 *     `RELEASE`. In one simple-protocol query a `COMMIT` would commit the installer's transaction
 *     half-way (before hardening and postflight ran); a `ROLLBACK TO` could unwind the installer's
 *     own work.
 *   - `copy`: every `COPY`. `COPY ... FROM STDIN` would hand the wire protocol to the migration; a
 *     migration has no use for bulk transfer.
 *
 * `destructive` lists the statements that remove schema or data (`DROP` of anything but an index,
 * `TRUNCATE`, `DELETE`, `ALTER ... DROP <column>`). The installer refuses them in a migration the manifest does not
 * declare `destructive: true`, and refuses a declared-destructive migration without an explicit
 * approval. This is a token rule like the guard, not a parser: an `UPDATE` that overwrites data
 * or an `ALTER COLUMN ... TYPE` that narrows it is not reported.
 */
export interface MigrationStatementFindings {
  readonly violations: readonly SqlGuardViolation[]
  readonly destructive: readonly { readonly offset: number; readonly detail: string }[]
}

const TRANSACTION_CONTROL_HEADS = new Set([
  'begin',
  'start',
  'commit',
  'end',
  'rollback',
  'abort',
  'savepoint',
  'release',
])
/** `ALTER TABLE t ALTER c DROP <x>` / `DROP CONSTRAINT` remove no column data. */
const NON_DESTRUCTIVE_ALTER_DROPS = new Set([
  'constraint',
  'not',
  'default',
  'expression',
  'identity',
])

export function findMigrationStatementFindings(sql: string): MigrationStatementFindings {
  if (typeof sql !== 'string') throw new TypeError('plugin SQL must be a string')
  let tokens: Token[]
  try {
    tokens = tokenize(sql)
  } catch (error) {
    if (!(error instanceof SqlLexError)) throw error
    return {
      violations: [{ rule: 'unparseable', offset: error.offset, depth: 0, detail: error.message }],
      destructive: [],
    }
  }
  const violations: SqlGuardViolation[] = []
  const destructive: { offset: number; detail: string }[] = []
  let statementStart = true
  let head: string | null = null
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind === 'punct' && token.value === ';') {
      statementStart = true
      head = null
      continue
    }
    const atStart = statementStart
    statementStart = false
    if (token.kind !== 'word') continue
    if (atStart) {
      head = token.value
      if (TRANSACTION_CONTROL_HEADS.has(head)) {
        violations.push({
          rule: 'transaction-control',
          offset: token.offset,
          depth: 0,
          detail: head.toUpperCase(),
        })
      } else if (head === 'copy') {
        violations.push({ rule: 'copy', offset: token.offset, depth: 0, detail: 'COPY' })
      } else if (head === 'truncate' || head === 'delete') {
        destructive.push({ offset: token.offset, detail: head.toUpperCase() })
      } else if (head === 'drop') {
        // An index holds no data of its own; every other DROP removes schema or rows.
        const object = tokens[index + 1]
        if (!(object?.kind === 'word' && object.value === 'index')) {
          destructive.push({ offset: token.offset, detail: 'DROP' })
        }
      }
      continue
    }
    if (head === 'alter' && token.value === 'drop') {
      const next = tokens[index + 1]
      if (!(next?.kind === 'word' && NON_DESTRUCTIVE_ALTER_DROPS.has(next.value))) {
        destructive.push({ offset: token.offset, detail: 'ALTER ... DROP' })
      }
    }
  }
  return { violations, destructive }
}

/**
 * PLAT-104 S4: the DML profile. `storage.query` and `storage.transaction` run plugin SQL as the
 * installation's runtime role `plugin_r_<suffix>` (SET LOCAL ROLE from `sara_app`, decision D-D).
 * On top of every refusal of the guard above (role/tenant escapes, procedural entry points,
 * forbidden functions, nested string literals), each statement must:
 *
 *   - `dml-shape`: be exactly ONE statement (one optional trailing `;`) whose first word is
 *     SELECT, WITH, INSERT, UPDATE or DELETE and whose main verb (the first of SELECT/INSERT/
 *     UPDATE/DELETE/MERGE at parenthesis depth 0) is SELECT, INSERT, UPDATE or DELETE. MERGE,
 *     `SELECT ... INTO` (creates a table), EXPLAIN, LOCK, LISTEN/NOTIFY, cursors and every
 *     utility statement are refused. The executor additionally sends it through the extended
 *     protocol, which the server itself refuses for more than one command.
 *   - `dml-write-in-read` (read mode, `storage.query`): the main verb is SELECT and no word
 *     INSERT, DELETE, MERGE or UPDATE appears anywhere -- that includes a data-modifying CTE
 *     (`WITH x AS (DELETE ...) SELECT ...`). `FOR UPDATE` is the one exception; the READ ONLY
 *     transaction refuses it anyway. The executor runs read mode in a READ ONLY transaction, so
 *     this rule and the database refuse the same thing independently.
 *   - `foreign-reference`: name nothing outside the installation's own schema. Any name starting
 *     with `pg_` (pg_catalog, every system catalog, pg_toast, pg_temp, and every pg_* function such
 *     as advisory locks, pg_sleep or pg_notify), `information_schema`, and any qualified name whose
 *     first part is a schema other than the installation's own (`public.tenant`, `extensions.x`,
 *     `plugin_i_<other>.t`) is refused -- whether that schema is listed by the caller from the live
 *     catalog (`knownSchemas`) or is one of the fixed platform schemas below. The system catalogs
 *     are readable by PUBLIC, so the database would NOT refuse `SELECT * FROM pg_roles`; this rule
 *     is what does. The `*_to_xml` builtins that read a relation named by a string are refused too.
 *
 * What it still does not do (same deferral and trigger as the guard above): it is a token rule,
 * not a parser. An alias that happens to equal a schema name is refused (fail closed); a string
 * literal whose text contains an escape keyword is refused even when it is only data -- plugin
 * data belongs in bound parameters, which are never scanned.
 */
export type PluginDmlMode = 'read' | 'write'

export interface PluginDmlGuardOptions {
  readonly mode: PluginDmlMode
  /** The installation's own schema (`plugin_i_<suffix>`), re-derived by the caller from the DB. */
  readonly ownSchema: string
  /** Every schema that exists in the database (pg_namespace); any other than ownSchema is foreign. */
  readonly knownSchemas?: Iterable<string>
}

const DML_HEADS = new Set(['select', 'with', 'insert', 'update', 'delete'])
const DML_VERBS = new Set(['select', 'insert', 'update', 'delete', 'merge'])
const DML_ALLOWED_VERBS = new Set(['select', 'insert', 'update', 'delete'])
const FIXED_FOREIGN_SCHEMAS = new Set([
  'public',
  'extensions',
  'information_schema',
  'auth',
  'storage',
  'graphql',
  'graphql_public',
  'realtime',
  'vault',
  'net',
  'cron',
  'supabase_functions',
  'supabase_migrations',
])
const RELATION_READING_FUNCTION_PREFIXES = ['table_to_xml', 'schema_to_xml', 'database_to_xml']

const isPunct = (token: Token | undefined, value: string): boolean =>
  token?.kind === 'punct' && token.value === value
const isWord = (token: Token | undefined, value: string): boolean =>
  token?.kind === 'word' && token.value === value

export function findPluginDmlStatementFindings(
  sql: string,
  options: PluginDmlGuardOptions
): SqlGuardViolation[] {
  if (typeof sql !== 'string') throw new TypeError('plugin SQL must be a string')
  if (options.mode !== 'read' && options.mode !== 'write') {
    throw new TypeError('DML guard mode must be read or write')
  }
  if (
    typeof options.ownSchema !== 'string' ||
    !/^plugin_i_[0-9a-f]{20}$/u.test(options.ownSchema)
  ) {
    throw new TypeError('DML guard needs the installation schema name')
  }
  const violations = findPluginSqlGuardViolations(sql)
  let tokens: Token[]
  try {
    tokens = tokenize(sql)
  } catch (error) {
    if (!(error instanceof SqlLexError)) throw error
    // findPluginSqlGuardViolations already reported it as unparseable.
    return violations
  }
  const push = (rule: SqlGuardRule, token: Token | undefined, detail: string): void => {
    violations.push({ rule, offset: token?.offset ?? 0, depth: 0, detail })
  }

  // Exactly one statement: a `;` may only be the last token.
  const semicolons = tokens.filter((token) => isPunct(token, ';'))
  const lastToken = tokens.at(-1)
  if (
    semicolons.length > 1 ||
    (semicolons.length === 1 && lastToken !== semicolons[0]) ||
    (semicolons.length === 1 && tokens.length === 1)
  ) {
    push('dml-shape', semicolons[0], 'exactly one statement is allowed')
  }
  const body = semicolons.length === 1 && lastToken === semicolons[0] ? tokens.slice(0, -1) : tokens
  const head = body[0]
  if (head?.kind !== 'word' || !DML_HEADS.has(head.value)) {
    push('dml-shape', head, `statement must start with SELECT, WITH, INSERT, UPDATE or DELETE`)
    return violations
  }

  let depth = 0
  let verb: Token | null = null
  const foreign = new Set(FIXED_FOREIGN_SCHEMAS)
  for (const schema of options.knownSchemas ?? []) foreign.add(schema.toLowerCase())
  foreign.delete(options.ownSchema)
  for (let index = 0; index < body.length; index += 1) {
    const token = body[index]
    if (isPunct(token, '(')) depth += 1
    else if (isPunct(token, ')')) {
      depth -= 1
      if (depth < 0) push('dml-shape', token, 'unbalanced parenthesis')
    }
    if (token.kind === 'word') {
      if (depth === 0 && verb === null && DML_VERBS.has(token.value)) verb = token
      if (token.value === 'into') {
        const before = body[index - 1]
        if (!(isWord(before, 'insert') || isWord(before, 'merge'))) {
          push('dml-shape', token, 'SELECT ... INTO is refused')
        }
      }
      if (options.mode === 'read') {
        const before = body[index - 1]
        const lockingUpdate =
          token.value === 'update' && (isWord(before, 'for') || isWord(before, 'key'))
        if (['insert', 'delete', 'merge', 'update'].includes(token.value) && !lockingUpdate) {
          push('dml-write-in-read', token, `${token.value.toUpperCase()} in storage.query`)
        }
      }
    }
    if (isName(token)) {
      const name = nameValue(token)
      if (name.startsWith('pg_') || name === 'information_schema') {
        push('foreign-reference', token, `reference to ${name}`)
      } else if (
        !isPunct(body[index - 1], '.') &&
        isPunct(body[index + 1], '.') &&
        (foreign.has(name) || (name.startsWith('plugin_') && name !== options.ownSchema))
      ) {
        push('foreign-reference', token, `reference into schema ${name}`)
      } else if (
        isPunct(body[index + 1], '(') &&
        RELATION_READING_FUNCTION_PREFIXES.some((prefix) => name.startsWith(prefix))
      ) {
        push('foreign-reference', token, `${name}(...) reads a relation named by a string`)
      }
    }
  }
  if (depth !== 0) push('dml-shape', lastToken, 'unbalanced parenthesis')
  if (verb === null || !DML_ALLOWED_VERBS.has(verb.value)) {
    push('dml-shape', verb ?? head, `main statement must be SELECT, INSERT, UPDATE or DELETE`)
  } else if (options.mode === 'read' && verb.value !== 'select') {
    push('dml-write-in-read', verb, `${verb.value.toUpperCase()} in storage.query`)
  }
  return violations
}

/** Throws PluginSqlGuardError when the statement is not an admissible plugin DML statement. */
export function assertPluginDmlStatementAllowed(sql: string, options: PluginDmlGuardOptions): void {
  const violations = findPluginDmlStatementFindings(sql, options)
  if (violations.length > 0) throw new PluginSqlGuardError(violations)
}
