/**
 * A small, deliberately literal SQL reader for the three BRD3 Schema V1 migrations.
 *
 * It is not a PostgreSQL parser and does not try to be one. It reads exactly the shapes those
 * files are written in — `CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE`, `CREATE POLICY`,
 * `CREATE TRIGGER`, `GRANT` / `REVOKE`, `INSERT`, `LOCK TABLE`, `RAISE EXCEPTION` and the row
 * security statements — and turns them into structured facts, so the contract suite can assert
 * about a foreign key's column list rather than about the spelling of a line.
 *
 * Two properties matter and are the reason this exists rather than a wall of regexes over the raw
 * text:
 *
 *   * comments are stripped before anything is read, including comments inside `DO` blocks, so a
 *     migration cannot satisfy a contract assertion by explaining itself in prose;
 *   * function bodies are held out of the DDL scan, so the `INSERT` inside a trigger function is
 *     never mistaken for a seed and the `SELECT count(*)` inside a guard function is never
 *     mistaken for a rollback's representability probe.
 *
 * Text inside `DO` blocks — including DDL passed to `EXECUTE` as a string literal — IS read, because
 * an `EXECUTE 'ALTER TABLE ... NO FORCE ROW LEVEL SECURITY'` is a real statement with real effects.
 */

export interface SqlFragment {
  /** The statement text, comments already stripped. */
  readonly sql: string
  /** The body of the enclosing `DO` block, when this fragment came from inside one. */
  readonly doBody: string | null
  /** Character offset of this fragment in the comment-stripped file, for ordering assertions. */
  readonly offset: number
}

export interface ParsedForeignKey {
  readonly constraintName: string | null
  readonly table: string
  readonly columns: readonly string[]
  readonly targetRelation: string
  readonly targetColumns: readonly string[]
  readonly onDelete: string | null
  readonly notValid: boolean
  readonly declaredIn: 'create_table' | 'alter_table'
}

export interface ParsedUnique {
  readonly constraintName: string | null
  readonly table: string
  readonly columns: readonly string[]
}

export interface ParsedCheck {
  readonly constraintName: string | null
  readonly table: string
  readonly expression: string
}

export interface ParsedColumn {
  readonly name: string
  readonly definition: string
}

export interface ParsedTable {
  readonly name: string
  readonly temporary: boolean
  readonly ifNotExists: boolean
  readonly body: string
  readonly columns: readonly ParsedColumn[]
  readonly primaryKey: readonly string[]
  readonly uniques: readonly ParsedUnique[]
  readonly checks: readonly ParsedCheck[]
  readonly foreignKeys: readonly ParsedForeignKey[]
}

export interface ParsedIndex {
  readonly name: string
  readonly table: string
  readonly unique: boolean
  readonly ifNotExists: boolean
  readonly columns: readonly string[]
  readonly predicate: string | null
  readonly offset: number
}

export interface ParsedAddedColumn {
  readonly table: string
  readonly column: string
  readonly ifNotExists: boolean
  readonly definition: string
}

export interface ParsedAddedConstraint {
  readonly table: string
  readonly name: string
  readonly definition: string
  readonly doBody: string | null
  /** The `;`-delimited fragment the statement sits in, which is the guard that wraps it. */
  readonly fragment: string
}

export interface ParsedNamedDrop {
  readonly kind: 'table' | 'index' | 'column' | 'constraint' | 'trigger' | 'policy' | 'function'
  readonly target: string
  readonly table: string | null
  readonly ifExists: boolean
  readonly offset: number
}

export interface ParsedRowSecurity {
  readonly table: string
  readonly action: 'ENABLE' | 'DISABLE' | 'FORCE' | 'NO FORCE'
  readonly offset: number
}

export interface ParsedPolicy {
  readonly name: string
  readonly table: string
  readonly command: string | null
  readonly roles: readonly string[]
  readonly using: string | null
  readonly withCheck: string | null
  readonly offset: number
}

export interface ParsedTrigger {
  readonly name: string
  readonly table: string
  readonly constraintTrigger: boolean
  readonly deferrable: boolean
  readonly initiallyDeferred: boolean
  readonly offset: number
}

export interface ParsedPrivilege {
  readonly kind: 'GRANT' | 'REVOKE'
  readonly privileges: string
  readonly objectKind: 'TABLE' | 'FUNCTION' | 'UNKNOWN'
  readonly object: string
  readonly role: string
}

export interface ParsedInsert {
  readonly target: string
  readonly columns: readonly string[]
  readonly onConflict: string | null
  readonly values: readonly (readonly string[])[]
  readonly sql: string
}

export interface ParsedLock {
  readonly table: string
  readonly mode: string
  readonly offset: number
}

export interface ParsedRaise {
  readonly message: string
  readonly offset: number
}

export interface ParsedFunction {
  readonly name: string
  readonly orReplace: boolean
  readonly securityDefiner: boolean
  readonly body: string
}

export interface AnalyzedSqlFile {
  readonly id: string
  readonly raw: string
  /** The file with every comment removed. */
  readonly code: string
  /** `code` with function bodies removed, which is what every DDL fact below is read from. */
  readonly ddl: string
  readonly fragments: readonly SqlFragment[]
  readonly doBlocks: readonly { readonly tag: string; readonly body: string }[]
  readonly tables: readonly ParsedTable[]
  readonly indexes: readonly ParsedIndex[]
  readonly addedColumns: readonly ParsedAddedColumn[]
  readonly addedConstraints: readonly ParsedAddedConstraint[]
  readonly validatedConstraints: readonly {
    readonly name: string
    readonly doBody: string | null
    readonly fragment: string
  }[]
  readonly drops: readonly ParsedNamedDrop[]
  readonly rowSecurity: readonly ParsedRowSecurity[]
  readonly policies: readonly ParsedPolicy[]
  readonly triggers: readonly ParsedTrigger[]
  readonly privileges: readonly ParsedPrivilege[]
  readonly inserts: readonly ParsedInsert[]
  readonly locks: readonly ParsedLock[]
  readonly raises: readonly ParsedRaise[]
  readonly functions: readonly ParsedFunction[]
}

const DOLLAR_TAG = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/

function dollarTagAt(sql: string, index: number): string | null {
  if (sql[index] !== '$') {
    return null
  }
  const match = DOLLAR_TAG.exec(sql.slice(index, index + 80))
  return match ? match[0] : null
}

/** Removes `--` and block comments, recursing into dollar-quoted bodies. */
export function stripSqlComments(sql: string): string {
  let out = ''
  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    if (char === '-' && sql[index + 1] === '-') {
      while (index < sql.length && sql[index] !== '\n') {
        index += 1
      }
      continue
    }
    if (char === '/' && sql[index + 1] === '*') {
      index += 2
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) {
        index += 1
      }
      index = Math.min(index + 2, sql.length)
      out += ' '
      continue
    }
    if (char === "'" || char === '"') {
      const quote = char
      out += char
      index += 1
      while (index < sql.length) {
        if (sql[index] === quote) {
          out += sql[index]
          index += 1
          if (sql[index] === quote) {
            out += sql[index]
            index += 1
            continue
          }
          break
        }
        out += sql[index]
        index += 1
      }
      continue
    }
    const tag = dollarTagAt(sql, index)
    if (tag) {
      const close = sql.indexOf(tag, index + tag.length)
      const end = close === -1 ? sql.length : close + tag.length
      const inner = sql.slice(index + tag.length, close === -1 ? sql.length : close)
      out += tag + stripSqlComments(inner) + (close === -1 ? '' : tag)
      index = end
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** Splits on `;` outside string literals and dollar-quoted bodies. */
export function splitStatements(code: string): { sql: string; offset: number }[] {
  const statements: { sql: string; offset: number }[] = []
  let buffer = ''
  let start = 0
  let index = 0
  const push = (): void => {
    if (buffer.trim().length > 0) {
      statements.push({ sql: buffer.trim(), offset: start })
    }
    buffer = ''
  }
  while (index < code.length) {
    if (buffer.trim().length === 0) {
      start = index
    }
    const char = code[index]
    if (char === "'" || char === '"') {
      const quote = char
      buffer += char
      index += 1
      while (index < code.length) {
        buffer += code[index]
        if (code[index] === quote) {
          index += 1
          if (code[index] === quote) {
            buffer += code[index]
            index += 1
            continue
          }
          break
        }
        index += 1
      }
      continue
    }
    const tag = dollarTagAt(code, index)
    if (tag) {
      const close = code.indexOf(tag, index + tag.length)
      const end = close === -1 ? code.length : close + tag.length
      buffer += code.slice(index, end)
      index = end
      continue
    }
    if (char === ';') {
      push()
      index += 1
      continue
    }
    buffer += char
    index += 1
  }
  push()
  return statements
}

/** Reads the balanced `(...)` starting at or after `from`; returns the inner text and end index. */
export function readBalanced(text: string, from: number): { inner: string; end: number } | null {
  let index = text.indexOf('(', from)
  if (index === -1) {
    return null
  }
  const open = index
  let depth = 0
  while (index < text.length) {
    const char = text[index]
    if (char === "'" || char === '"') {
      const quote = char
      index += 1
      while (index < text.length) {
        if (text[index] === quote) {
          index += 1
          if (text[index] === quote) {
            index += 1
            continue
          }
          break
        }
        index += 1
      }
      continue
    }
    const tag = dollarTagAt(text, index)
    if (tag) {
      const close = text.indexOf(tag, index + tag.length)
      index = close === -1 ? text.length : close + tag.length
      continue
    }
    if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth -= 1
      if (depth === 0) {
        return { inner: text.slice(open + 1, index), end: index + 1 }
      }
    }
    index += 1
  }
  return null
}

/** Splits a parenthesised body on top-level commas. */
export function splitTopLevel(body: string, separator = ','): string[] {
  const parts: string[] = []
  let buffer = ''
  let depth = 0
  let index = 0
  while (index < body.length) {
    const char = body[index]
    if (char === "'" || char === '"') {
      const quote = char
      buffer += char
      index += 1
      while (index < body.length) {
        buffer += body[index]
        if (body[index] === quote) {
          index += 1
          if (body[index] === quote) {
            buffer += body[index]
            index += 1
            continue
          }
          break
        }
        index += 1
      }
      continue
    }
    if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth -= 1
    }
    if (char === separator && depth === 0) {
      parts.push(buffer.trim())
      buffer = ''
      index += 1
      continue
    }
    buffer += char
    index += 1
  }
  if (buffer.trim().length > 0) {
    parts.push(buffer.trim())
  }
  return parts
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function columnList(text: string): string[] {
  return splitTopLevel(text).map((column) =>
    column
      .trim()
      .replace(/\s+.*$/, '')
      .toLowerCase()
  )
}

function parseForeignKeyClause(
  table: string,
  constraintName: string | null,
  clause: string,
  declaredIn: 'create_table' | 'alter_table'
): ParsedForeignKey | null {
  const keyword = /FOREIGN\s+KEY\s*\(/i.exec(clause)
  if (!keyword) {
    return null
  }
  const columns = readBalanced(clause, keyword.index)
  if (!columns) {
    return null
  }
  const references = /REFERENCES\s+([A-Za-z_][\w.]*)\s*\(/i.exec(clause.slice(columns.end))
  if (!references) {
    return null
  }
  const targetColumns = readBalanced(clause.slice(columns.end), references.index)
  if (!targetColumns) {
    return null
  }
  const tail = clause.slice(columns.end + targetColumns.end)
  const onDelete = /ON\s+DELETE\s+(CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION)/i.exec(
    tail
  )
  return {
    constraintName,
    table,
    columns: columnList(columns.inner),
    targetRelation: references[1].toLowerCase(),
    targetColumns: columnList(targetColumns.inner),
    onDelete: onDelete ? normalizeWhitespace(onDelete[1]).toUpperCase() : null,
    notValid: /\bNOT\s+VALID\b/i.test(tail),
    declaredIn,
  }
}

function parseCreateTable(statement: string): ParsedTable | null {
  const header =
    /^CREATE\s+(TEMP\s+|TEMPORARY\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w.]*)\s*\(/i.exec(
      statement
    )
  if (!header) {
    return null
  }
  const body = readBalanced(statement, header.index + header[0].length - 1)
  if (!body) {
    return null
  }
  const items = splitTopLevel(body.inner)
  const columns: ParsedColumn[] = []
  const uniques: ParsedUnique[] = []
  const checks: ParsedCheck[] = []
  const foreignKeys: ParsedForeignKey[] = []
  let primaryKey: string[] = []
  const table = header[3].toLowerCase()

  for (const item of items) {
    const named = /^CONSTRAINT\s+(\w+)\s+([\s\S]*)$/i.exec(item)
    const constraintName = named ? named[1].toLowerCase() : null
    const clause = named ? named[2] : item

    if (/^PRIMARY\s+KEY\s*\(/i.test(clause)) {
      const keyColumns = readBalanced(clause, 0)
      primaryKey = keyColumns ? columnList(keyColumns.inner) : []
      continue
    }
    if (/^UNIQUE\s*\(/i.test(clause)) {
      const uniqueColumns = readBalanced(clause, 0)
      uniques.push({
        constraintName,
        table,
        columns: uniqueColumns ? columnList(uniqueColumns.inner) : [],
      })
      continue
    }
    if (/^CHECK\s*\(/i.test(clause)) {
      const expression = readBalanced(clause, 0)
      checks.push({ constraintName, table, expression: expression ? expression.inner : '' })
      continue
    }
    if (/^FOREIGN\s+KEY\s*\(/i.test(clause)) {
      const parsed = parseForeignKeyClause(table, constraintName, clause, 'create_table')
      if (parsed) {
        foreignKeys.push(parsed)
      }
      continue
    }
    const column = /^(\w+)\s+([\s\S]*)$/.exec(item)
    if (column && !named) {
      columns.push({ name: column[1].toLowerCase(), definition: normalizeWhitespace(column[2]) })
      if (/PRIMARY\s+KEY/i.test(column[2])) {
        primaryKey = [column[1].toLowerCase()]
      }
    }
  }

  return {
    name: table,
    temporary: Boolean(header[1]),
    ifNotExists: Boolean(header[2]),
    body: body.inner,
    columns,
    primaryKey,
    uniques,
    checks,
    foreignKeys,
  }
}

function parseValuesTuples(sql: string, from: number): string[][] {
  const tuples: string[][] = []
  let cursor = from
  for (;;) {
    const next = sql.indexOf('(', cursor)
    if (next === -1) {
      break
    }
    const between = sql.slice(cursor, next)
    if (!/^[\s,]*$/.test(between)) {
      break
    }
    const tuple = readBalanced(sql, next)
    if (!tuple) {
      break
    }
    tuples.push(
      splitTopLevel(tuple.inner).map((value) => {
        const trimmed = value.trim()
        const quoted = /^'([\s\S]*)'$/.exec(trimmed)
        return quoted ? quoted[1].replace(/''/g, "'") : trimmed
      })
    )
    cursor = tuple.end
  }
  return tuples
}

function parseInsert(sql: string): ParsedInsert | null {
  const header = /INSERT\s+INTO\s+([A-Za-z_][\w.]*)\s*/i.exec(sql)
  if (!header) {
    return null
  }
  let cursor = header.index + header[0].length
  let columns: string[] = []
  if (sql[cursor] === '(') {
    const columnBody = readBalanced(sql, cursor)
    if (columnBody) {
      columns = columnList(columnBody.inner)
      cursor = columnBody.end
    }
  }
  const values = /\bVALUES\b/i.exec(sql.slice(cursor))
  const tuples = values ? parseValuesTuples(sql, cursor + values.index + values[0].length) : []
  const conflict = /\bON\s+CONFLICT\b([\s\S]*)$/i.exec(sql)
  return {
    target: header[1].toLowerCase(),
    columns,
    onConflict: conflict ? normalizeWhitespace(conflict[1]) : null,
    values: tuples,
    sql,
  }
}

function collect<T>(
  pattern: RegExp,
  text: string,
  read: (match: RegExpExecArray) => T | null
): T[] {
  const results: T[] = []
  const regex = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  )
  let match = regex.exec(text)
  while (match) {
    const value = read(match)
    if (value !== null) {
      results.push(value)
    }
    match = regex.exec(text)
  }
  return results
}

export function analyzeSqlFile(id: string, raw: string): AnalyzedSqlFile {
  const code = stripSqlComments(raw)
  const statements = splitStatements(code)

  const doBlocks: { tag: string; body: string }[] = []
  const fragments: SqlFragment[] = []
  const functions: ParsedFunction[] = []
  const ddlStatements: string[] = []

  for (const statement of statements) {
    const isFunction = /^CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\b/i.test(statement.sql)
    if (isFunction) {
      const name = /FUNCTION\s+([A-Za-z_][\w.]*)\s*\(/i.exec(statement.sql)
      const bodyStart = /\bAS\s+(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/i.exec(statement.sql)
      let body = ''
      if (bodyStart) {
        const tag = bodyStart[1]
        const open = bodyStart.index + bodyStart[0].length
        const close = statement.sql.indexOf(tag, open)
        body = statement.sql.slice(open, close === -1 ? statement.sql.length : close)
      }
      functions.push({
        name: name ? name[1].toLowerCase() : 'unknown',
        orReplace: /^CREATE\s+OR\s+REPLACE\b/i.test(statement.sql),
        securityDefiner: /\bSECURITY\s+DEFINER\b/i.test(statement.sql),
        body,
      })
      continue
    }

    ddlStatements.push(statement.sql)

    const doHeader = /^DO\s+(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/i.exec(statement.sql)
    if (doHeader) {
      const tag = doHeader[1]
      const open = doHeader.index + doHeader[0].length
      const close = statement.sql.indexOf(tag, open)
      const body = statement.sql.slice(open, close === -1 ? statement.sql.length : close)
      doBlocks.push({ tag: tag.replace(/\$/g, ''), body })
      for (const inner of splitStatements(body)) {
        fragments.push({ sql: inner.sql, doBody: body, offset: statement.offset + inner.offset })
      }
      continue
    }

    fragments.push({ sql: statement.sql, doBody: null, offset: statement.offset })
  }

  const ddl = ddlStatements.join(';\n')

  const tables: ParsedTable[] = []
  for (const fragment of fragments) {
    const parsed = parseCreateTable(
      fragment.sql.replace(/^[\s\S]*?(CREATE\s+(TEMP\s+|TEMPORARY\s+)?TABLE)/i, '$1')
    )
    if (parsed && /CREATE\s+(TEMP\s+|TEMPORARY\s+)?TABLE/i.test(fragment.sql)) {
      tables.push(parsed)
    }
  }

  const indexes = collect(
    /CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?(\w+)\s+ON\s+([A-Za-z_][\w.]*)\s*\(/gi,
    ddl,
    (match) => {
      const columns = readBalanced(ddl, match.index + match[0].length - 1)
      if (!columns) {
        return null
      }
      const tail = ddl.slice(columns.end)
      const predicate = /^\s*WHERE\s+([\s\S]*?);/i.exec(tail)
      return {
        name: match[3].toLowerCase(),
        table: match[4].toLowerCase(),
        unique: Boolean(match[1]),
        ifNotExists: Boolean(match[2]),
        columns: columnList(columns.inner),
        predicate: predicate ? normalizeWhitespace(predicate[1]) : null,
        offset: match.index,
      } satisfies ParsedIndex
    }
  )

  const addedColumns = collect(
    /ALTER\s+TABLE\s+([A-Za-z_][\w.]*)\s+ADD\s+COLUMN\s+(IF\s+NOT\s+EXISTS\s+)?(\w+)\s+([^;]*)/gi,
    ddl,
    (match) => ({
      table: match[1].toLowerCase(),
      column: match[3].toLowerCase(),
      ifNotExists: Boolean(match[2]),
      definition: normalizeWhitespace(match[4]),
    })
  )

  const addedConstraints: ParsedAddedConstraint[] = []
  for (const fragment of fragments) {
    for (const match of collect(
      /ALTER\s+TABLE\s+([A-Za-z_][\w.]*)\s+ADD\s+CONSTRAINT\s+(\w+)\s+([\s\S]*)$/gi,
      fragment.sql,
      (found) => found
    )) {
      addedConstraints.push({
        table: match[1].toLowerCase(),
        name: match[2].toLowerCase(),
        definition: normalizeWhitespace(match[3]),
        doBody: fragment.doBody,
        fragment: fragment.sql,
      })
    }
  }

  const validatedConstraints: { name: string; doBody: string | null; fragment: string }[] = []
  for (const fragment of fragments) {
    for (const match of collect(
      /VALIDATE\s+CONSTRAINT\s+(\w+)/gi,
      fragment.sql,
      (found) => found
    )) {
      validatedConstraints.push({
        name: match[1].toLowerCase(),
        doBody: fragment.doBody,
        fragment: fragment.sql,
      })
    }
  }

  const drops: ParsedNamedDrop[] = [
    ...collect(/DROP\s+TABLE\s+(IF\s+EXISTS\s+)?([A-Za-z_][\w.]*)/gi, ddl, (match) => ({
      kind: 'table' as const,
      target: match[2].toLowerCase(),
      table: null,
      ifExists: Boolean(match[1]),
      offset: match.index,
    })),
    ...collect(/DROP\s+INDEX\s+(IF\s+EXISTS\s+)?([A-Za-z_][\w.]*)/gi, ddl, (match) => ({
      kind: 'index' as const,
      target: match[2].toLowerCase().replace(/^public\./, ''),
      table: null,
      ifExists: Boolean(match[1]),
      offset: match.index,
    })),
    ...collect(
      /ALTER\s+TABLE\s+([A-Za-z_][\w.]*)\s+DROP\s+COLUMN\s+(IF\s+EXISTS\s+)?(\w+)/gi,
      ddl,
      (match) => ({
        kind: 'column' as const,
        target: match[3].toLowerCase(),
        table: match[1].toLowerCase(),
        ifExists: Boolean(match[2]),
        offset: match.index,
      })
    ),
    ...collect(
      /ALTER\s+TABLE\s+([A-Za-z_][\w.]*)\s+DROP\s+CONSTRAINT\s+(IF\s+EXISTS\s+)?(\w+|%I)/gi,
      ddl,
      (match) => ({
        kind: 'constraint' as const,
        target: match[3].toLowerCase(),
        table: match[1].toLowerCase(),
        ifExists: Boolean(match[2]),
        offset: match.index,
      })
    ),
    ...collect(
      /DROP\s+TRIGGER\s+(IF\s+EXISTS\s+)?(\w+)\s+ON\s+([A-Za-z_][\w.]*)/gi,
      ddl,
      (match) => ({
        kind: 'trigger' as const,
        target: match[2].toLowerCase(),
        table: match[3].toLowerCase(),
        ifExists: Boolean(match[1]),
        offset: match.index,
      })
    ),
    ...collect(
      /DROP\s+POLICY\s+(IF\s+EXISTS\s+)?(\w+)\s+ON\s+([A-Za-z_][\w.]*)/gi,
      ddl,
      (match) => ({
        kind: 'policy' as const,
        target: match[2].toLowerCase(),
        table: match[3].toLowerCase(),
        ifExists: Boolean(match[1]),
        offset: match.index,
      })
    ),
    ...collect(/DROP\s+FUNCTION\s+(IF\s+EXISTS\s+)?([A-Za-z_][\w.]*)/gi, ddl, (match) => ({
      kind: 'function' as const,
      target: match[2].toLowerCase(),
      table: null,
      ifExists: Boolean(match[1]),
      offset: match.index,
    })),
  ]

  const rowSecurity = collect(
    /ALTER\s+TABLE\s+([A-Za-z_][\w.]*)\s+(ENABLE|DISABLE|FORCE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY/gi,
    ddl,
    (match) => ({
      table: match[1].toLowerCase(),
      action: normalizeWhitespace(match[2]).toUpperCase() as ParsedRowSecurity['action'],
      offset: match.index,
    })
  )

  const policies = collect(
    /CREATE\s+POLICY\s+(\w+)\s+ON\s+([A-Za-z_][\w.]*)([\s\S]*?)(?=;)/gi,
    ddl,
    (match) => {
      const tail = match[3]
      const command = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(tail)
      const roles = /\bTO\s+([\w\s,]+?)(?=\s+USING|\s+WITH|\s*$)/i.exec(tail)
      const usingClause = /\bUSING\s*\(/i.exec(tail)
      const withCheckClause = /\bWITH\s+CHECK\s*\(/i.exec(tail)
      const usingExpression = usingClause ? readBalanced(tail, usingClause.index) : null
      const withCheckExpression = withCheckClause ? readBalanced(tail, withCheckClause.index) : null
      return {
        name: match[1].toLowerCase(),
        table: match[2].toLowerCase(),
        command: command ? command[1].toUpperCase() : null,
        roles: roles ? roles[1].split(',').map((role) => role.trim().toLowerCase()) : [],
        using: usingExpression ? normalizeWhitespace(usingExpression.inner) : null,
        withCheck: withCheckExpression ? normalizeWhitespace(withCheckExpression.inner) : null,
        offset: match.index,
      } satisfies ParsedPolicy
    }
  )

  const triggers = collect(
    /CREATE\s+(CONSTRAINT\s+)?TRIGGER\s+(\w+)([\s\S]*?)(?=;)/gi,
    ddl,
    (match) => {
      const tail = match[3]
      const table = /\bON\s+([A-Za-z_][\w.]*)/i.exec(tail)
      return {
        name: match[2].toLowerCase(),
        table: table ? table[1].toLowerCase() : 'unknown',
        constraintTrigger: Boolean(match[1]),
        deferrable: /\bDEFERRABLE\b/i.test(tail),
        initiallyDeferred: /\bINITIALLY\s+DEFERRED\b/i.test(tail),
        offset: match.index,
      } satisfies ParsedTrigger
    }
  )

  const privileges = collect(
    /\b(GRANT|REVOKE)\s+([\s\S]*?)\s+ON\s+(TABLE\s+|FUNCTION\s+)?([A-Za-z_][\w.]*(?:\s*\([^)]*\))?)\s+(?:TO|FROM)\s+(\w+)/gi,
    ddl,
    (match) => ({
      kind: match[1].toUpperCase() as ParsedPrivilege['kind'],
      privileges: normalizeWhitespace(match[2]).toUpperCase(),
      objectKind: match[3]
        ? (normalizeWhitespace(match[3]).toUpperCase() as 'TABLE' | 'FUNCTION')
        : ('UNKNOWN' as const),
      object: normalizeWhitespace(match[4]).toLowerCase(),
      role: match[5].toLowerCase(),
    })
  )

  const inserts: ParsedInsert[] = []
  for (const fragment of fragments) {
    if (/\bINSERT\s+INTO\b/i.test(fragment.sql)) {
      const parsed = parseInsert(fragment.sql)
      if (parsed) {
        inserts.push(parsed)
      }
    }
  }

  const locks = collect(
    /LOCK\s+TABLE\s+([A-Za-z_][\w.]*)\s+IN\s+([A-Z\s]+?)\s+MODE/gi,
    ddl,
    (match) => ({
      table: match[1].toLowerCase(),
      mode: normalizeWhitespace(match[2]).toUpperCase(),
      offset: match.index,
    })
  )

  const raises = collect(/RAISE\s+EXCEPTION\s+'([\s\S]*?)'/gi, ddl, (match) => ({
    message: normalizeWhitespace(match[1]),
    offset: match.index,
  }))

  return {
    id,
    raw,
    code,
    ddl,
    fragments,
    doBlocks,
    tables,
    indexes,
    addedColumns,
    addedConstraints,
    validatedConstraints,
    drops,
    rowSecurity,
    policies,
    triggers,
    privileges,
    inserts,
    locks,
    raises,
    functions,
  }
}

export function bareRelationName(name: string): string {
  return name.replace(/^public\./, '')
}

/** Parses a bare `FOREIGN KEY (...) REFERENCES ...` clause, as it appears in an `ADD CONSTRAINT`. */
export function parseForeignKeyDefinition(
  table: string,
  constraintName: string | null,
  definition: string
): ParsedForeignKey | null {
  return parseForeignKeyClause(table, constraintName, definition, 'alter_table')
}

/** Splits on a top-level keyword such as `AND`, ignoring parenthesised and quoted regions. */
export function splitTopLevelKeyword(text: string, keyword: string): string[] {
  const parts: string[] = []
  const upper = keyword.toUpperCase()
  let buffer = ''
  let depth = 0
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === "'" || char === '"') {
      const quote = char
      buffer += char
      index += 1
      while (index < text.length) {
        buffer += text[index]
        if (text[index] === quote) {
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth -= 1
    }
    if (depth === 0 && /\s/.test(char)) {
      const ahead = text.slice(index).replace(/^\s+/, '')
      if (
        ahead.toUpperCase().startsWith(`${upper} `) ||
        ahead.toUpperCase().startsWith(`${upper}\n`)
      ) {
        parts.push(buffer.trim())
        buffer = ''
        index = text.indexOf(ahead.slice(0, 1), index) + upper.length
        continue
      }
    }
    buffer += char
    index += 1
  }
  if (buffer.trim().length > 0) {
    parts.push(buffer.trim())
  }
  return parts.filter((part) => part.length > 0)
}

/** Reads the string literals from a `<column> IN ('a', 'b')` or `<column> = 'a'` predicate. */
export function parseLiteralSet(expression: string, column: string): string[] | null {
  const inList = new RegExp(`\\b${column}\\s+IN\\s*\\(`, 'i').exec(expression)
  if (inList) {
    const body = readBalanced(expression, inList.index + inList[0].length - 1)
    if (!body) {
      return null
    }
    return splitTopLevel(body.inner).map((value) => value.trim().replace(/^'|'$/g, ''))
  }
  const equality = new RegExp(`\\b${column}\\s*=\\s*'([^']*)'`, 'i').exec(expression)
  if (equality) {
    return [equality[1]]
  }
  return null
}
