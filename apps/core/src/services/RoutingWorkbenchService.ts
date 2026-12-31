import { currentWorkbenchMail, getWorkbenchEmailRecords, workbenchMailReadable } from '../db/repositories/emailMessage'
import { calendarEventActiveSql } from './CalendarOwnerSettings'
import fs from 'fs'
import path from 'path'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'

type WorkbenchMode = 'dry-run' | 'preview'

type Primitive = string | number | boolean | null

interface FieldPaletteItem {
  path: string
  value_type: 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array'
  sample_value: Primitive | string
}

export interface RoutingWorkbenchElementType {
  key: string
  label: string
  description: string
}

export interface RoutingWorkbenchRouteCatalogItem {
  id: string
  method: string
  path: string
  route_ref: string
  module: string
  handler: string
  route_file: string | null
  auth: boolean
  description: string
  read_write_classification: 'read' | 'write'
  mutation_risk: 'low' | 'medium'
  dry_run_capability: 'metadata-only'
  mode_support: WorkbenchMode[]
  input_schema: Record<string, unknown> | null
  output_schema: Record<string, unknown> | null
  supported_element_types: string[]
  disabled_reason: string | null
}

export interface RoutingWorkbenchRecordSummary {
  content_restricted?: boolean
  id: string
  element_type: string
  label: string
  subtitle: string | null
  summary: Record<string, unknown>
}

export interface RoutingWorkbenchRecordBulkItem {
  content_restricted?: boolean
  id: string
  element_type: string
  label: string
  subtitle: string | null
  record_json: Record<string, unknown>
  field_palette: FieldPaletteItem[]
}

interface SkillPayload {
  key: string
  name: string
  description?: string | null
  module: string
  route_ref: string
  element_type: string
  expression: string
  expression_ast?: Record<string, unknown> | null
  decision_config?: Record<string, unknown> | null
  target_config?: Record<string, unknown> | null
  sample_config?: Record<string, unknown> | null
}

type TokenType =
  | 'number'
  | 'string'
  | 'identifier'
  | 'lparen'
  | 'rparen'
  | 'operator'
  | 'semicolon'
  | 'eof'

interface Token {
  type: TokenType
  value: string
}

type AstNode =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'identifier'; path: string }
  | { kind: 'unary'; operator: string; argument: AstNode }
  | { kind: 'binary'; operator: string; left: AstNode; right: AstNode }
  | { kind: 'call'; name: string; args: AstNode[] }

interface EvaluationTraceEntry {
  kind: 'identifier' | 'call'
  path?: string
  name?: string
  value: unknown
}

interface WorkbenchReader {
  userId?: string | null
  isPlatformAdmin?: boolean
}

// Mail follow-up proposals persist the source in performance_metrics (AutonomyLoopService).
function proposalReadable(reader: WorkbenchReader) {
  if (reader.isPlatformAdmin) return sql<boolean>`true`
  const source = sql`ai_proposal.performance_metrics->>'source_entity_id'`
  return sql<boolean>`(ai_proposal.performance_metrics->>'source_entity_type' IS DISTINCT FROM 'email_message'
    OR EXISTS (SELECT 1 FROM email_message
      WHERE email_message.tenant_id = ai_proposal.tenant_id
      AND email_message.id = CASE WHEN ${source} ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        THEN (${source})::uuid END
      AND ${currentWorkbenchMail()}
      AND ${workbenchMailReadable(reader.userId)}))`
}

function calendarReadable(reader: WorkbenchReader) {
  if (reader.isPlatformAdmin) return sql<boolean>`true`
  return reader.userId ? sql<boolean>`calendar_event.user_id = ${reader.userId}::uuid` : sql<boolean>`false`
}

function currentCalendarEvent(reader: WorkbenchReader) {
  const active = calendarEventActiveSql('calendar_event')
  if (reader.isPlatformAdmin) return active
  return sql<boolean>`${active} AND calendar_event.deleted_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM object_ref ref WHERE ref.tenant_id = calendar_event.tenant_id
    AND ref.object_type = 'calendar_event' AND ref.object_id = calendar_event.id
    AND (ref.deleted_at IS NOT NULL OR ref.no_ai_usage))`
}

interface DryRunInput extends WorkbenchReader {
  tenantId: string
  userId: string | null
  routeRef: string
  elementType: string
  recordIds: string[]
  expression: string
  decisionConfig?: Record<string, unknown> | null
  targetConfig?: Record<string, unknown> | null
  sampleConfig?: Record<string, unknown> | null
  mode: WorkbenchMode
  skillId?: string | null
}

const MAX_SAMPLE_SIZE = 50
const PG_UNDEFINED_TABLE = '42P01'

const ELEMENT_TYPES: RoutingWorkbenchElementType[] = [
  { key: 'email', label: 'Emails', description: 'Email messages from synced inboxes.' },
  { key: 'contact', label: 'Contacts', description: 'CRM contacts/person records.' },
  { key: 'company', label: 'Companies', description: 'Company records.' },
  { key: 'hat', label: 'Hats', description: 'Hat/role records.' },
  { key: 'project', label: 'Projects', description: 'Project records.' },
  { key: 'initiative', label: 'Initiatives', description: 'Initiative records.' },
  { key: 'task', label: 'Tasks', description: 'Task records.' },
  { key: 'proposal', label: 'Proposals', description: 'AI proposal records.' },
  { key: 'note', label: 'Notes', description: 'Knowledge and notes records.' },
  { key: 'calendar_event', label: 'Calendar Events', description: 'Calendar event records.' },
  { key: 'automation', label: 'Automations', description: 'Behavior and workflow records.' },
  { key: 'work_item', label: 'Work Items', description: 'AI work item records.' },
  { key: 'agent', label: 'Agents', description: 'AI employee records.' },
]

function stripBackticks(value: string): string {
  return value.replace(/^`/, '').replace(/`$/, '').trim()
}

function docsCandidates(): string[] {
  return [
    path.resolve(process.cwd(), 'docs/endpoints.md'),
    path.resolve(process.cwd(), '..', '..', 'docs/endpoints.md'),
  ]
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function normalizeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entryValue]) => [
        key,
        normalizeValue(entryValue),
      ])
    )
  }
  return value
}

function flattenObject(
  value: unknown,
  prefix = '',
  depth = 0,
  output: FieldPaletteItem[] = []
): FieldPaletteItem[] {
  if (depth > 4) return output

  if (Array.isArray(value)) {
    output.push({
      path: prefix,
      value_type: 'array',
      sample_value: JSON.stringify(value.slice(0, 3)),
    })
    value.slice(0, 3).forEach((entry, index) => {
      flattenObject(entry, prefix ? `${prefix}[${index}]` : `[${index}]`, depth + 1, output)
    })
    return output
  }

  if (value && typeof value === 'object') {
    if (prefix) {
      output.push({
        path: prefix,
        value_type: 'object',
        sample_value: '{…}',
      })
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      flattenObject(child, prefix ? `${prefix}.${key}` : key, depth + 1, output)
    }
    return output
  }

  const valueType: FieldPaletteItem['value_type'] =
    value === null
      ? 'null'
      : typeof value === 'number'
        ? 'number'
        : typeof value === 'boolean'
          ? 'boolean'
          : 'string'

  output.push({
    path: prefix,
    value_type: valueType,
    sample_value:
      value === null
        ? 'null'
        : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
          ? value
          : String(value),
  })
  return output
}

function toComparable(value: unknown): number | string {
  if (typeof value === 'number') return value
  if (value instanceof Date) return value.getTime()
  return String(value ?? '')
}

function toBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.trim().length > 0 && value !== 'false'
  return value !== null && value !== undefined
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

function getByPath(value: unknown, pathValue: string): unknown {
  if (!pathValue) return value
  const normalizedPath = pathValue.replace(/\[(\d+)\]/g, '.$1')
  return normalizedPath.split('.').reduce<unknown>((acc, segment) => {
    if (acc === null || acc === undefined) return undefined
    if (Array.isArray(acc)) {
      const index = Number(segment)
      return Number.isNaN(index) ? undefined : acc[index]
    }
    if (typeof acc === 'object') {
      return (acc as Record<string, unknown>)[segment]
    }
    return undefined
  }, value)
}

function daysBetween(a: unknown, b: unknown): number {
  const left = new Date(String(a))
  const right = new Date(String(b))
  if (Number.isNaN(left.getTime()) || Number.isNaN(right.getTime())) return 0
  return Math.round((left.getTime() - right.getTime()) / (1000 * 60 * 60 * 24))
}

class Tokenizer {
  private readonly input: string
  private index = 0

  constructor(input: string) {
    this.input = input
  }

  tokenize(): Token[] {
    const tokens: Token[] = []
    while (this.index < this.input.length) {
      const char = this.input[this.index]
      if (/\s/.test(char)) {
        this.index += 1
        continue
      }
      if (/[0-9]/.test(char)) {
        let value = char
        this.index += 1
        while (this.index < this.input.length && /[0-9.]/.test(this.input[this.index])) {
          value += this.input[this.index]
          this.index += 1
        }
        tokens.push({ type: 'number', value })
        continue
      }
      if (char === '"' || char === "'") {
        const quote = char
        let value = ''
        this.index += 1
        while (this.index < this.input.length && this.input[this.index] !== quote) {
          if (this.input[this.index] === '\\' && this.index + 1 < this.input.length) {
            value += this.input[this.index + 1]
            this.index += 2
          } else {
            value += this.input[this.index]
            this.index += 1
          }
        }
        if (this.input[this.index] !== quote) {
          throw new Error('Unterminated string literal')
        }
        this.index += 1
        tokens.push({ type: 'string', value })
        continue
      }
      if (/[A-Za-z_]/.test(char)) {
        let value = char
        this.index += 1
        while (this.index < this.input.length && /[A-Za-z0-9_.]/.test(this.input[this.index])) {
          value += this.input[this.index]
          this.index += 1
        }
        tokens.push({ type: 'identifier', value })
        continue
      }
      const twoChar = this.input.slice(this.index, this.index + 2)
      if (['>=', '<=', '==', '!='].includes(twoChar)) {
        tokens.push({ type: 'operator', value: twoChar })
        this.index += 2
        continue
      }
      if (['+', '-', '*', '/', '>', '<'].includes(char)) {
        tokens.push({ type: 'operator', value: char })
        this.index += 1
        continue
      }
      if (char === '(') {
        tokens.push({ type: 'lparen', value: char })
        this.index += 1
        continue
      }
      if (char === ')') {
        tokens.push({ type: 'rparen', value: char })
        this.index += 1
        continue
      }
      if (char === ';' || char === ',') {
        tokens.push({ type: 'semicolon', value: char })
        this.index += 1
        continue
      }
      throw new Error(`Unexpected token "${char}"`)
    }
    tokens.push({ type: 'eof', value: '' })
    return tokens
  }
}

class Parser {
  private readonly tokens: Token[]
  private index = 0

  constructor(tokens: Token[]) {
    this.tokens = tokens
  }

  parse(): AstNode {
    const expression = this.parseOr()
    this.expect('eof')
    return expression
  }

  private current(): Token {
    return this.tokens[this.index]
  }

  private match(type: TokenType, value?: string): boolean {
    const current = this.current()
    if (current.type !== type) return false
    if (value !== undefined && current.value.toUpperCase() !== value.toUpperCase()) return false
    this.index += 1
    return true
  }

  private expect(type: TokenType, value?: string): Token {
    const current = this.current()
    if (
      current.type !== type ||
      (value !== undefined && current.value.toUpperCase() !== value.toUpperCase())
    ) {
      throw new Error(`Expected ${value ?? type}, got ${current.value || current.type}`)
    }
    this.index += 1
    return current
  }

  private parseOr(): AstNode {
    let node = this.parseAnd()
    while (this.match('identifier', 'OR')) {
      node = { kind: 'binary', operator: 'OR', left: node, right: this.parseAnd() }
    }
    return node
  }

  private parseAnd(): AstNode {
    let node = this.parseEquality()
    while (this.match('identifier', 'AND')) {
      node = { kind: 'binary', operator: 'AND', left: node, right: this.parseEquality() }
    }
    return node
  }

  private parseEquality(): AstNode {
    let node = this.parseComparison()
    while (this.current().type === 'operator' && ['==', '!='].includes(this.current().value)) {
      const operator = this.current().value
      this.index += 1
      node = { kind: 'binary', operator, left: node, right: this.parseComparison() }
    }
    return node
  }

  private parseComparison(): AstNode {
    let node = this.parseAdditive()
    while (
      this.current().type === 'operator' &&
      ['>', '<', '>=', '<='].includes(this.current().value)
    ) {
      const operator = this.current().value
      this.index += 1
      node = { kind: 'binary', operator, left: node, right: this.parseAdditive() }
    }
    return node
  }

  private parseAdditive(): AstNode {
    let node = this.parseMultiplicative()
    while (this.current().type === 'operator' && ['+', '-'].includes(this.current().value)) {
      const operator = this.current().value
      this.index += 1
      node = { kind: 'binary', operator, left: node, right: this.parseMultiplicative() }
    }
    return node
  }

  private parseMultiplicative(): AstNode {
    let node = this.parseUnary()
    while (this.current().type === 'operator' && ['*', '/'].includes(this.current().value)) {
      const operator = this.current().value
      this.index += 1
      node = { kind: 'binary', operator, left: node, right: this.parseUnary() }
    }
    return node
  }

  private parseUnary(): AstNode {
    if (this.match('identifier', 'NOT')) {
      return { kind: 'unary', operator: 'NOT', argument: this.parseUnary() }
    }
    if (this.match('operator', '-')) {
      return { kind: 'unary', operator: '-', argument: this.parseUnary() }
    }
    return this.parsePrimary()
  }

  private parsePrimary(): AstNode {
    const current = this.current()
    if (current.type === 'number') {
      this.index += 1
      return { kind: 'literal', value: Number(current.value) }
    }
    if (current.type === 'string') {
      this.index += 1
      return { kind: 'literal', value: current.value }
    }
    if (current.type === 'identifier') {
      this.index += 1
      const upper = current.value.toUpperCase()
      if (upper === 'TRUE') return { kind: 'literal', value: true }
      if (upper === 'FALSE') return { kind: 'literal', value: false }
      if (upper === 'NULL') return { kind: 'literal', value: null }
      if (this.match('lparen')) {
        const args: AstNode[] = []
        if (!this.match('rparen')) {
          do {
            args.push(this.parseOr())
          } while (this.match('semicolon'))
          this.expect('rparen')
        }
        return { kind: 'call', name: current.value.toUpperCase(), args }
      }
      return { kind: 'identifier', path: current.value }
    }
    if (this.match('lparen')) {
      const expression = this.parseOr()
      this.expect('rparen')
      return expression
    }
    throw new Error(`Unexpected token ${current.value || current.type}`)
  }
}

class Evaluator {
  readonly trace: EvaluationTraceEntry[] = []
  private readonly context: Record<string, unknown>

  constructor(context: Record<string, unknown>) {
    this.context = context
  }

  evaluate(node: AstNode): unknown {
    switch (node.kind) {
      case 'literal':
        return node.value
      case 'identifier': {
        const value = getByPath(this.context, node.path)
        this.trace.push({ kind: 'identifier', path: node.path, value })
        return value
      }
      case 'unary': {
        const arg = this.evaluate(node.argument)
        if (node.operator === 'NOT') return !toBoolean(arg)
        if (node.operator === '-') return -toNumber(arg)
        return arg
      }
      case 'binary': {
        const left = this.evaluate(node.left)
        const right = this.evaluate(node.right)
        switch (node.operator) {
          case '+':
            return toNumber(left) + toNumber(right)
          case '-':
            return toNumber(left) - toNumber(right)
          case '*':
            return toNumber(left) * toNumber(right)
          case '/':
            return toNumber(right) === 0 ? 0 : toNumber(left) / toNumber(right)
          case '>':
            return toComparable(left) > toComparable(right)
          case '<':
            return toComparable(left) < toComparable(right)
          case '>=':
            return toComparable(left) >= toComparable(right)
          case '<=':
            return toComparable(left) <= toComparable(right)
          case '==':
            return left === right
          case '!=':
            return left !== right
          case 'AND':
            return toBoolean(left) && toBoolean(right)
          case 'OR':
            return toBoolean(left) || toBoolean(right)
          default:
            return null
        }
      }
      case 'call': {
        const args = node.args.map((entry) => this.evaluate(entry))
        const value = this.call(node.name, args)
        this.trace.push({ kind: 'call', name: node.name, value })
        return value
      }
    }
  }

  private call(name: string, args: unknown[]): unknown {
    switch (name) {
      case 'IF':
        return toBoolean(args[0]) ? args[1] : args[2]
      case 'AND':
        return args.every((entry) => toBoolean(entry))
      case 'OR':
        return args.some((entry) => toBoolean(entry))
      case 'NOT':
        return !toBoolean(args[0])
      case 'ROUND':
        return Number(toNumber(args[0]).toFixed(Math.max(0, Math.trunc(toNumber(args[1])))))
      case 'MIN':
        return Math.min(toNumber(args[0]), toNumber(args[1]))
      case 'MAX':
        return Math.max(toNumber(args[0]), toNumber(args[1]))
      case 'COALESCE':
        return args.find((entry) => entry !== null && entry !== undefined && entry !== '') ?? null
      case 'JSON_GET':
        return getByPath(
          args[0],
          String(args[1] ?? '')
            .replace(/^\$\./, '')
            .replace(/^\$/, '')
        )
      case 'DATEDIFF':
        return String(args[2] ?? 'days').toLowerCase() === 'days'
          ? daysBetween(args[0], args[1])
          : 0
      default:
        throw new Error(`Unsupported function ${name}`)
    }
  }
}

export class RoutingWorkbenchService {
  private readonly db = getDatabase()
  private catalogCache: RoutingWorkbenchRouteCatalogItem[] | null = null

  private isMissingWorkbenchTable(error: unknown): boolean {
    return Boolean(
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: string }).code === PG_UNDEFINED_TABLE
    )
  }

  async getCatalog() {
    return {
      routes: this.loadCatalog(),
      element_types: ELEMENT_TYPES,
      max_sample_size: MAX_SAMPLE_SIZE,
    }
  }

  async searchRecords(input: WorkbenchReader & {
    tenantId: string
    elementType: string
    q?: string
    limit?: number
  }): Promise<RoutingWorkbenchRecordSummary[]> {
    const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_SAMPLE_SIZE)
    const query = input.q?.trim() || ''

    switch (input.elementType) {
      case 'email': {
        const readable = workbenchMailReadable(input.userId, input.isPlatformAdmin)
        const rows = await this.db
          .selectFrom('email_message')
          .select([
            'id',
            'subject',
            'from_name',
            'from_email_norm',
            'received_at',
            'direction',
            'spam_state',
          ])
          .where('tenant_id', '=', input.tenantId)
          .select(readable.as('workbench_readable'))
          .where(input.isPlatformAdmin ? sql<boolean>`email_message.deleted_at IS NULL` : currentWorkbenchMail())
          .$if(Boolean(query), (qb) =>
            qb.where(readable).where(
              sql<boolean>`(coalesce(subject, '') ilike ${`%${query}%`}
                or coalesce(from_name, '') ilike ${`%${query}%`}
                or coalesce(from_email_norm, '') ilike ${`%${query}%`})`
            )
          )
          .orderBy('received_at', 'desc')
          .limit(limit)
          .execute()

        return rows.map((row) => ({
          id: row.id,
          element_type: 'email',
          ...(!row.workbench_readable && { content_restricted: true }),
          label: row.workbench_readable ? row.subject || '(no subject)' : row.id,
          subtitle: row.workbench_readable ? [row.from_name, row.from_email_norm].filter(Boolean).join(' · ') || null : null,
          summary: {
            received_at: row.received_at?.toISOString() ?? null,
            direction: row.direction,
            spam_state: row.spam_state,
          },
        }))
      }
      case 'contact': {
        const rows = await this.db
          .selectFrom('contact')
          .select(['id', 'first_name', 'last_name', 'contacts', 'updated_at'])
          .where('tenant_id', '=', input.tenantId)
          .$if(Boolean(query), (qb) =>
            qb.where(
              sql<boolean>`(concat_ws(' ', first_name, last_name) ilike ${`%${query}%`}
                or coalesce(contacts::text, '') ilike ${`%${query}%`})`
            )
          )
          .orderBy('updated_at', 'desc')
          .limit(limit)
          .execute()

        return rows.map((row) => {
          const contacts = asRecord(row.contacts)
          return {
            id: row.id,
            element_type: 'contact',
            label: `${row.first_name} ${row.last_name}`.trim(),
            subtitle: typeof contacts.email === 'string' ? contacts.email : null,
            summary: {
              updated_at: row.updated_at.toISOString(),
            },
          }
        })
      }
      case 'company':
        return this.genericSearch({
          table: 'company',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'name', 'industry', 'updated_at'],
          label: (row) => row.name,
          subtitle: (row) => row.industry,
          summary: (row) => ({ updated_at: row.updated_at?.toISOString?.() ?? null }),
          whereSql: sql<boolean>`coalesce(name, '') ilike ${`%${query}%`}
            or coalesce(industry, '') ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'company',
        })
      case 'hat':
        return this.genericSearch({
          table: 'hats',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'name', 'description', 'updated_at'],
          label: (row) => row.name,
          subtitle: (row) => row.description,
          summary: (row) => ({ updated_at: row.updated_at?.toISOString?.() ?? null }),
          whereSql: sql<boolean>`coalesce(name, '') ilike ${`%${query}%`}
            or coalesce(description, '') ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'hat',
        })
      case 'project':
        return this.genericSearch({
          table: 'project',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'name', 'status', 'updated_at'],
          label: (row) => row.name,
          subtitle: (row) => row.status,
          summary: (row) => ({ updated_at: row.updated_at?.toISOString?.() ?? null }),
          whereSql: sql<boolean>`coalesce(name, '') ilike ${`%${query}%`}
            or coalesce(description, '') ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'project',
        })
      case 'initiative':
        return this.genericSearch({
          table: 'initiative',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'name', 'status', 'updated_at'],
          label: (row) => row.name,
          subtitle: (row) => row.status,
          summary: (row) => ({ updated_at: row.updated_at?.toISOString?.() ?? null }),
          whereSql: sql<boolean>`coalesce(name, '') ilike ${`%${query}%`}
            or coalesce(code, '') ilike ${`%${query}%`}
            or coalesce(notes, '') ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'initiative',
        })
      case 'task':
        return this.genericSearch({
          table: 'task',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'title', 'status', 'updated_at'],
          label: (row) => row.title,
          subtitle: (row) => row.status,
          summary: (row) => ({ updated_at: row.updated_at?.toISOString?.() ?? null }),
          whereSql: sql<boolean>`coalesce(title, '') ilike ${`%${query}%`}
            or coalesce(description, '') ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'task',
        })
      case 'proposal':
        return this.genericSearch({
          table: 'ai_proposal',
          readable: proposalReadable(input),
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'title', 'status', 'updated_at'],
          label: (row) => row.title,
          subtitle: (row) => row.status,
          summary: (row) => ({ updated_at: row.updated_at?.toISOString?.() ?? null }),
          whereSql: sql<boolean>`(coalesce(title, '') ilike ${`%${query}%`}
            or coalesce(summary, '') ilike ${`%${query}%`}
            or coalesce(type, '') ilike ${`%${query}%`})`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'proposal',
        })
      case 'note':
        return this.genericSearch({
          table: 'notes',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'title', 'status', 'updated_at'],
          label: (row) => row.title,
          subtitle: (row) => row.status,
          summary: (row) => ({ updated_at: row.updated_at?.toISOString?.() ?? null }),
          whereSql: sql<boolean>`coalesce(title, '') ilike ${`%${query}%`}
            or coalesce(preview_text, '') ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'note',
        })
      case 'calendar_event':
        return this.genericSearch({
          table: 'calendar_event',
          readable: calendarReadable(input),
          active: currentCalendarEvent(input),
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'title', 'status', 'start_time', 'start_date', 'updated_at'],
          label: (row) => row.title || '(untitled event)',
          subtitle: (row) => row.status,
          summary: (row) => ({
            start_time: row.start_time?.toISOString?.() ?? null,
            start_date: row.start_date ?? null,
            updated_at: row.updated_at?.toISOString?.() ?? null,
          }),
          whereSql: sql<boolean>`(coalesce(title, '') ilike ${`%${query}%`}
            or coalesce(description, '') ilike ${`%${query}%`}
            or coalesce(location, '') ilike ${`%${query}%`})`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'calendar_event',
        })
      case 'automation':
        return this.genericSearch({
          table: 'automation',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'name', 'description', 'updated_at', 'is_enabled'],
          label: (row) => row.name,
          subtitle: (row) => (row.is_enabled ? 'enabled' : 'disabled'),
          summary: (row) => ({
            updated_at: row.updated_at?.toISOString?.() ?? null,
            is_enabled: row.is_enabled ?? false,
          }),
          whereSql: sql<boolean>`coalesce(name, '') ilike ${`%${query}%`}
            or coalesce(description, '') ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'automation',
        })
      case 'work_item':
        return this.genericSearch({
          table: 'ai_work_item',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'status', 'updated_at', 'created_at'],
          label: (row) => `Work item ${String(row.id).slice(0, 8)}`,
          subtitle: (row) => row.status,
          summary: (row) => ({
            updated_at: row.updated_at?.toISOString?.() ?? null,
            created_at: row.created_at?.toISOString?.() ?? null,
          }),
          whereSql: sql<boolean>`coalesce(status, '') ilike ${`%${query}%`} or id::text ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'work_item',
        })
      case 'agent':
        return this.genericSearch({
          table: 'agent',
          tenantId: input.tenantId,
          query,
          limit,
          select: ['id', 'display_name', 'role_name', 'status', 'updated_at'],
          label: (row) => row.display_name || row.id,
          subtitle: (row) => row.role_name || row.status,
          summary: (row) => ({
            updated_at: row.updated_at?.toISOString?.() ?? null,
            status: row.status,
          }),
          whereSql: sql<boolean>`coalesce(display_name, '') ilike ${`%${query}%`}
            or coalesce(role_name, '') ilike ${`%${query}%`}
            or coalesce(name, '') ilike ${`%${query}%`}`,
          orderBy: ['updated_at', 'desc'],
          elementType: 'agent',
        })
      default:
        throw new Error(`Unsupported element type "${input.elementType}"`)
    }
  }

  async bulkRecords(input: WorkbenchReader & {
    tenantId: string
    elementType: string
    ids: string[]
  }): Promise<RoutingWorkbenchRecordBulkItem[]> {
    const ids = Array.from(new Set(input.ids)).slice(0, MAX_SAMPLE_SIZE)
    if (ids.length === 0) return []

    const mapRows = (rows: Array<Record<string, unknown>>, elementType: string) =>
      rows.map(({ workbench_readable, ...fields }) => {
        // Filter before deriving labels, palette samples, expression results or persisted traces.
        const restricted = workbench_readable === false
        const row = restricted ? Object.fromEntries(Object.entries(fields).filter(([key]) =>
          ['id', 'status', 'sync_state', 'spam_state', 'direction', 'received_at', 'sent_at', 'cost_tokens',
            'created_at', 'updated_at', 'start_time', 'end_time', 'start_date', 'end_date'].includes(key))) : fields
        return {
          ...(restricted && { content_restricted: true }),
          id: String(row.id),
          element_type: elementType,
          label: restricted ? String(row.id) : this.labelFor(elementType, row),
          subtitle: this.subtitleFor(elementType, row),
          record_json: normalizeValue(row) as Record<string, unknown>,
          field_palette: flattenObject(normalizeValue(row)).filter((entry) => Boolean(entry.path)),
        }
      })

    switch (input.elementType) {
      case 'email': {
        const rows = await getWorkbenchEmailRecords({ tenantId: input.tenantId }, ids, input.userId, input.isPlatformAdmin)
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'contact': {
        const rows = await this.db
          .selectFrom('contact')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'company': {
        const rows = await this.db
          .selectFrom('company')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'hat': {
        const rows = await this.db
          .selectFrom('hats')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'project': {
        const rows = await this.db
          .selectFrom('project')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'initiative': {
        const rows = await this.db
          .selectFrom('initiative')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'task': {
        const rows = await this.db
          .selectFrom('task')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'proposal': {
        const rows = await this.db
          .selectFrom('ai_proposal')
          .selectAll()
          .select(proposalReadable(input).as('workbench_readable'))
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'note': {
        const rows = await this.db
          .selectFrom('notes')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'calendar_event': {
        const rows = await this.db
          .selectFrom('calendar_event')
          .where(currentCalendarEvent(input))
          .select(calendarReadable(input).as('workbench_readable'))
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'automation': {
        const rows = await this.db
          .selectFrom('automation')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'work_item': {
        const rows = await this.db
          .selectFrom('ai_work_item')
          .selectAll()
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      case 'agent': {
        const rows = await this.db
          .selectFrom('agent')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', ids)
          .execute()
        return mapRows(rows as Array<Record<string, unknown>>, input.elementType)
      }
      default:
        throw new Error(`Unsupported element type "${input.elementType}"`)
    }
  }

  async dryRun(input: DryRunInput) {
    const route = this.loadCatalog().find((entry) => entry.route_ref === input.routeRef)
    if (!route) {
      throw new Error(`Unknown route "${input.routeRef}"`)
    }

    const records = await this.bulkRecords({
      tenantId: input.tenantId,
      userId: input.userId,
      isPlatformAdmin: input.isPlatformAdmin,
      elementType: input.elementType,
      ids: input.recordIds,
    })

    const expressionAst = input.expression.trim()
      ? new Parser(new Tokenizer(input.expression).tokenize()).parse()
      : null

    const conditionExpression =
      typeof input.decisionConfig?.condition_expression === 'string'
        ? input.decisionConfig.condition_expression
        : ''
    const conditionAst = conditionExpression.trim()
      ? new Parser(new Tokenizer(conditionExpression).tokenize()).parse()
      : null

    const started = Date.now()
    const rows = []

    for (const [index, record] of records.entries()) {
      const rowStarted = Date.now()
      const context = {
        record: record.record_json,
        input: {
          payload: {
            expression: input.expression,
            decision_config: input.decisionConfig ?? {},
            target_config: input.targetConfig ?? {},
            sample_config: input.sampleConfig ?? {},
            mode: input.mode,
          },
        },
        route: {
          method: route.method,
          path: route.path,
          module: route.module,
          handler: route.handler,
          read_write_classification: route.read_write_classification,
          mutation_risk: route.mutation_risk,
          dry_run_capability: route.dry_run_capability,
        },
        context: {
          tenant_id: input.tenantId,
          element_type: input.elementType,
          record_id: record.id,
          record_label: record.label,
          sample_index: index,
        },
        previous: null,
        constants: {
          mode: input.mode,
          sample_size: records.length,
        },
      }

      let expressionResult: unknown = null
      let conditionResult: unknown = null
      let selectedTarget: unknown = null
      let errorMessage: string | null = null
      let expressionTrace: EvaluationTraceEntry[] = []
      let conditionTrace: EvaluationTraceEntry[] = []

      try {
        if (expressionAst) {
          const evaluator = new Evaluator(context)
          expressionResult = evaluator.evaluate(expressionAst)
          expressionTrace = evaluator.trace
        }

        if (conditionAst) {
          const evaluator = new Evaluator({
            ...context,
            context: {
              ...(context.context as Record<string, unknown>),
              expression_result: expressionResult,
            },
          })
          conditionResult = evaluator.evaluate(conditionAst)
          conditionTrace = evaluator.trace
        }
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error)
      }

      if (conditionAst) {
        const passed = toBoolean(conditionResult)
        selectedTarget = passed
          ? (input.decisionConfig?.true_target ?? null)
          : (input.decisionConfig?.false_target ?? null)
      } else {
        selectedTarget = input.targetConfig ?? null
      }

      const warnings: string[] = []
      const errors: string[] = []
      if (route.read_write_classification === 'write') {
        warnings.push(
          'Mutating routes use metadata-only simulation unless an explicit dry-run adapter exists.'
        )
      }
      if (errorMessage) errors.push(errorMessage)

      const resultStatus = errors.length > 0 ? 'error' : warnings.length > 0 ? 'warning' : 'success'
      const wouldCall = [
        {
          method: route.method,
          path: route.path,
          route_ref: route.route_ref,
          dry_run_capability: route.dry_run_capability,
        },
      ]
      const wouldWrite =
        route.read_write_classification === 'write'
          ? [
              {
                type: 'route-mutation',
                path: route.path,
                simulated: true,
              },
            ]
          : []
      const wouldSend =
        route.path.includes('/outbound/') || route.path.includes('/integrations/')
          ? [
              {
                type: 'external-side-effect',
                path: route.path,
                simulated: true,
              },
            ]
          : []

      const rowResult = {
        record_id: record.id,
        record_label: record.label,
        ok: errors.length === 0,
        errors,
        warnings,
        calculated_values: {
          expression_result: expressionResult,
          condition_result: conditionResult,
        },
        decision_result: conditionAst ? toBoolean(conditionResult) : null,
        decision_trace: {
          condition_expression: conditionExpression || null,
          condition_result: conditionResult,
          selected_target: selectedTarget,
          reason:
            conditionAst && conditionResult !== null
              ? toBoolean(conditionResult)
                ? 'Condition matched true_target.'
                : 'Condition matched false_target.'
              : 'Direct target mapping used.',
        },
        target: selectedTarget,
        would_call: wouldCall,
        would_write: wouldWrite,
        would_send: wouldSend,
        output_preview: {
          route: route.route_ref,
          module: route.module,
          element_type: input.elementType,
          record_label: record.label,
          expression_result: expressionResult,
          selected_target: selectedTarget,
        },
        trace: {
          expression_ast: expressionAst,
          expression_trace: expressionTrace,
          condition_ast: conditionAst,
          condition_trace: conditionTrace,
          context,
        },
        duration_ms: Date.now() - rowStarted,
        status: resultStatus,
      }

      let runId = `ephemeral-${record.id}`
      try {
        const insertedRun = await this.db
          .insertInto('routing_workbench_run')
          .values({
            tenant_id: input.tenantId,
            skill_id: input.skillId ?? null,
            route_ref: route.route_ref,
            element_type: input.elementType,
            record_id: record.id,
            mode: input.mode,
            input_json: normalizeValue({
              expression: input.expression,
              decision_config: input.decisionConfig ?? {},
              target_config: input.targetConfig ?? {},
              sample_config: input.sampleConfig ?? {},
            }),
            result_json: normalizeValue(rowResult),
            trace_json: normalizeValue(rowResult.trace),
            status: resultStatus,
            duration_ms: rowResult.duration_ms,
            created_by: input.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        runId = insertedRun.id
      } catch (error) {
        if (!this.isMissingWorkbenchTable(error)) {
          throw error
        }
        warnings.push(
          'Dry-run persistence is unavailable until the routing_workbench_run table migration is applied.'
        )
        rowResult.warnings = warnings
        rowResult.status = errors.length > 0 ? 'error' : 'warning'
      }

      rows.push({
        ...rowResult,
        ...(record.content_restricted && { content_restricted: true }),
        run_id: runId,
      })
    }

    return {
      route,
      expression_ast: expressionAst,
      rows,
      duration_ms: Date.now() - started,
    }
  }

  async listSkills(tenantId: string) {
    try {
      return await this.db
        .selectFrom('routing_workbench_skill')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('active', '=', true)
        .orderBy('updated_at', 'desc')
        .execute()
    } catch (error) {
      if (this.isMissingWorkbenchTable(error)) {
        return []
      }
      throw error
    }
  }

  async getSkill(tenantId: string, id: string) {
    try {
      return await this.db
        .selectFrom('routing_workbench_skill')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .executeTakeFirst()
    } catch (error) {
      if (this.isMissingWorkbenchTable(error)) {
        return undefined
      }
      throw error
    }
  }

  async createSkill(tenantId: string, userId: string | null, payload: SkillPayload) {
    try {
      const inserted = await this.db
        .insertInto('routing_workbench_skill')
        .values({
          tenant_id: tenantId,
          key: payload.key,
          name: payload.name,
          description: payload.description ?? null,
          module: payload.module,
          route_ref: payload.route_ref,
          element_type: payload.element_type,
          expression: payload.expression,
          expression_ast_json: payload.expression_ast ?? {},
          decision_config_json: payload.decision_config ?? {},
          target_config_json: payload.target_config ?? {},
          sample_config_json: payload.sample_config ?? {},
          version: 1,
          active: true,
          created_by: userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      return inserted
    } catch (error) {
      if (this.isMissingWorkbenchTable(error)) {
        throw new Error(
          'Saved recipes are unavailable in this environment until the routing_workbench_skill table migration is applied.'
        )
      }
      throw error
    }
  }

  async updateSkill(tenantId: string, userId: string | null, id: string, payload: SkillPayload) {
    const current = await this.getSkill(tenantId, id)
    if (!current) throw new Error('Skill not found')

    try {
      await this.db
        .updateTable('routing_workbench_skill')
        .set({ active: false })
        .where('tenant_id', '=', tenantId)
        .where('key', '=', current.key)
        .where('active', '=', true)
        .execute()

      const inserted = await this.db
        .insertInto('routing_workbench_skill')
        .values({
          tenant_id: tenantId,
          key: current.key,
          name: payload.name,
          description: payload.description ?? null,
          module: payload.module,
          route_ref: payload.route_ref,
          element_type: payload.element_type,
          expression: payload.expression,
          expression_ast_json: payload.expression_ast ?? {},
          decision_config_json: payload.decision_config ?? {},
          target_config_json: payload.target_config ?? {},
          sample_config_json: payload.sample_config ?? {},
          version: current.version + 1,
          active: true,
          created_by: userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      return inserted
    } catch (error) {
      if (this.isMissingWorkbenchTable(error)) {
        throw new Error(
          'Saved recipes are unavailable in this environment until the routing_workbench_skill table migration is applied.'
        )
      }
      throw error
    }
  }

  private loadCatalog(): RoutingWorkbenchRouteCatalogItem[] {
    if (this.catalogCache) return this.catalogCache

    const docsPath = docsCandidates().find((candidate) => fs.existsSync(candidate))
    if (!docsPath) {
      throw new Error('Routing workbench catalog source docs/endpoints.md is missing')
    }

    const lines = fs.readFileSync(docsPath, 'utf8').split('\n')
    const items: RoutingWorkbenchRouteCatalogItem[] = []
    let currentSection: {
      title: string
      routeFile: string | null
    } | null = null

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const title = line.replace(/^##\s+/, '').trim()
        currentSection = title === 'Notes' ? null : { title, routeFile: null }
        continue
      }
      if (!currentSection) continue
      if (line.startsWith('- Route file:')) {
        currentSection.routeFile = stripBackticks(line.split(':').slice(1).join(':').trim())
        continue
      }
      if (!line.startsWith('|')) continue
      if (line.includes('Method') || line.includes('---')) continue
      const columns = line
        .split('|')
        .map((entry) => entry.trim())
        .filter(Boolean)
      if (columns.length < 3) continue
      const method = columns[0]
      const endpointPath = stripBackticks(columns[1])
      const description = columns[2]
      const routeRef = `${method} ${endpointPath}`
      const moduleName = currentSection.title.replace(/Routes$/, '')
      items.push({
        id: routeRef,
        method,
        path: endpointPath,
        route_ref: routeRef,
        module: moduleName,
        handler: routeRef,
        route_file: currentSection.routeFile,
        auth: !(
          endpointPath.startsWith('/api/auth') ||
          endpointPath.includes('/callback') ||
          endpointPath.includes('/webhook') ||
          endpointPath.includes('/health')
        ),
        description,
        read_write_classification:
          method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'read' : 'write',
        mutation_risk:
          method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? 'low' : 'medium',
        dry_run_capability: 'metadata-only',
        mode_support: ['dry-run', 'preview'],
        input_schema: null,
        output_schema: null,
        supported_element_types: ELEMENT_TYPES.map((entry) => entry.key),
        disabled_reason: null,
      })
    }

    this.catalogCache = items
    return items
  }

  private labelFor(elementType: string, row: Record<string, unknown>): string {
    switch (elementType) {
      case 'email':
        return String(row.subject || '(no subject)')
      case 'contact':
        return `${row.first_name || ''} ${row.last_name || ''}`.trim()
      case 'company':
      case 'hat':
      case 'project':
      case 'initiative':
      case 'automation':
      case 'task':
      case 'proposal':
      case 'note':
        return String(row.name || row.title || row.id)
      case 'calendar_event':
        return String(row.title || '(untitled event)')
      case 'work_item':
        return `Work item ${String(row.id).slice(0, 8)}`
      case 'agent':
        return String(row.display_name || row.name || row.id)
      default:
        return String(row.id)
    }
  }

  private subtitleFor(elementType: string, row: Record<string, unknown>): string | null {
    switch (elementType) {
      case 'email':
        return [row.from_name, row.from_email_norm].filter(Boolean).join(' · ') || null
      case 'contact': {
        const contacts = asRecord(row.contacts)
        return typeof contacts.email === 'string' ? contacts.email : null
      }
      case 'company':
        return row.industry ? String(row.industry) : null
      case 'hat':
      case 'project':
      case 'initiative':
      case 'task':
      case 'proposal':
      case 'note':
      case 'calendar_event':
      case 'automation':
      case 'work_item':
      case 'agent':
        return row.status ? String(row.status) : row.description ? String(row.description) : null
      default:
        return null
    }
  }

  private async genericSearch(input: {
    table: string
    readable?: ReturnType<typeof sql<boolean>>
    active?: ReturnType<typeof sql<boolean>>
    tenantId: string
    query: string
    limit: number
    select: string[]
    label: (row: Record<string, any>) => string
    subtitle: (row: Record<string, any>) => string | null
    summary: (row: Record<string, any>) => Record<string, unknown>
    whereSql: ReturnType<typeof sql<boolean>>
    orderBy: [string, 'asc' | 'desc']
    elementType: string
  }): Promise<RoutingWorkbenchRecordSummary[]> {
    const rows = await this.db
      .selectFrom(input.table as never)
      .select(input.select as never)
      .$if(Boolean(input.active), qb => qb.where(input.active!))
      .$if(Boolean(input.readable), qb => qb.select(input.readable!.as('workbench_readable'))
        .$if(Boolean(input.query), search => search.where(input.readable!)))
      .$if('tenant_id' in ({} as any) || true, (qb) =>
        // Some tables in the current schema do not carry tenant_id; Kysely still accepts the where
        qb.where(sql<boolean>`${sql.ref(`${input.table}.tenant_id`)} = ${input.tenantId}`)
      )
      .$if(Boolean(input.query), (qb) => qb.where(input.whereSql))
      .orderBy(input.orderBy[0] as never, input.orderBy[1])
      .limit(input.limit)
      .execute()
      .catch(async (error) => {
        // A failed scoped read must never retry without its access predicate.
        if (input.readable) throw error
        // Fallback for tables without tenant_id.
        return this.db
          .selectFrom(input.table as never)
          .select(input.select as never)
          .$if(Boolean(input.query), (qb) => qb.where(input.whereSql))
          .orderBy(input.orderBy[0] as never, input.orderBy[1])
          .limit(input.limit)
          .execute()
      })

    return (rows as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      element_type: input.elementType,
      ...(row.workbench_readable === false && { content_restricted: true }),
      label: row.workbench_readable === false ? String(row.id) : input.label(row),
      subtitle: input.subtitle(row),
      summary: input.summary(row),
    }))
  }
}

export const routingWorkbenchService = new RoutingWorkbenchService()
