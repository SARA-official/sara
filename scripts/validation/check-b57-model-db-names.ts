/** Read-only audit, no database connection or model call. Feed a complete captured provider request and
 * a fresh information_schema name inventory. No excerpts of private input are printed.
 *
 * Decided measure (SPEC-B57 §5.2 S0, planner decision 31.10.), fixed before the first acceptance:
 *  - A "DB name" is every table name and every column name that contains an underscore.
 *  - A single-word table name (agent, event, tag, tenant ...) counts only where it appears as an
 *    identifier (JSON field name, tool parameter/enum identifier, `<name>:<uuid>` reference prefix),
 *    never as an ordinary word in prose.
 *  - It is measured ONLY in system-owned text: system prompt, tool descriptions, field names in tool
 *    results, reference prefixes. User, content and assistant text and result VALUES are excluded.
 *  - Class per hit: glossary_key (approved key of the registry or of the rail contract in contract.ts),
 *    vertragssymbol (legacy call symbol: a tool name, parameter or enum identifier offered by THIS
 *    request's own 23 legacy tools; reported, not gated, disappears with S4), unexplained. The gate
 *    fails only on unexplained hits in gated regions. There is no hidden allowlist: explained hits
 *    are counted and their distinct names listed.
 *  - Direction metric "Formfehler-Runden je Lauf" (extra model rounds caused by wrong syntax) is a
 *    run-level figure; one provider request cannot measure it. It is reported as a documented field,
 *    not gated, and is measured with the 5.43 measures. Baseline: form errors 5.6 % over 7 days.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { MODEL_GLOSSARY, MODEL_GLOSSARY_FIELDS } from '../../apps/core/src/ai-employees/canonical/glossary/registry'
import { railContractKeys } from '../../apps/core/src/ai-employees/canonical/glossary/contract'

type Kind = 'table' | 'column'
interface DatabaseName { name: string; kind: Kind }
const GATED = ['system_prompt', 'tool_description', 'result_field_name', 'result_reference_prefix'] as const
const INFORMATIONAL = ['tool_identifier', 'message_text'] as const
type Region = typeof GATED[number] | typeof INFORMATIONAL[number]
type HitClass = 'glossary_key' | 'vertragssymbol' | 'unexplained'
interface Finding { name: string; kinds: Kind[]; region: Region; location: string; offset: number }

const IDENTIFIER_PARENTS = new Set(['properties', '$defs', 'definitions', 'patternProperties'])
const REFERENCE_PREFIX = /^([a-z][a-z0-9_]*):[0-9a-f]{8}-[0-9a-f]{4}-/i
const TOKEN = /[\p{L}\p{N}_$]+/gu

function argumentsFrom(argv: string[]): { names: string; input: string; output?: string } {
  const options: Record<string, string> = Object.create(null)
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]
    const value = argv[index + 1]
    if (!['--db-names', '--input', '--output'].includes(key) || !value || value.startsWith('--') || Object.hasOwn(options, key)) {
      throw new Error('B57_AUDIT_ARGUMENTS_INVALID')
    }
    options[key] = value
  }
  if (!options['--db-names'] || !options['--input']) throw new Error('B57_AUDIT_ARGUMENTS_INVALID')
  return { names: options['--db-names'], input: options['--input'], output: options['--output'] }
}

function readNames(path: string): DatabaseName[] {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('B57_AUDIT_DB_INVENTORY_INVALID')
  const names: DatabaseName[] = []
  for (const value of parsed) {
    if (value === null || typeof value !== 'object' || typeof value.name !== 'string' || !value.name ||
        !['table', 'column'].includes(value.kind)) throw new Error('B57_AUDIT_DB_INVENTORY_INVALID')
    names.push({ name: value.name, kind: value.kind })
  }
  return names
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function tryParseJson(text: string): unknown | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try { return JSON.parse(trimmed) } catch { return undefined }
}

/** Tool definitions come as {type:'function',function:{...}} or as flat native definitions. */
function toolParts(tool: unknown): { name?: string; description?: string; schema?: unknown } {
  if (!isRecord(tool)) return {}
  const body = isRecord(tool.function) ? tool.function : tool
  return {
    name: typeof body.name === 'string' ? body.name : undefined,
    description: typeof body.description === 'string' ? body.description : undefined,
    schema: body.parameters ?? body.inputSchema ?? body.input_schema,
  }
}

function messageText(content: unknown): string[] {
  if (typeof content === 'string') return [content]
  if (Array.isArray(content)) {
    return content.flatMap(part => typeof part === 'string' ? [part]
      : isRecord(part) && typeof part.text === 'string' ? [part.text] : [])
  }
  return []
}

function audit(input: Record<string, unknown>, names: DatabaseName[]) {
  const byName = new Map<string, Set<Kind>>()
  let namesInScope = 0
  for (const item of names) {
    const key = item.name.toLowerCase()
    const kinds = byName.get(key) ?? new Set<Kind>()
    if (!kinds.has(item.kind)) {
      kinds.add(item.kind)
      if (item.kind === 'table' || key.includes('_')) namesInScope++
    }
    byName.set(key, kinds)
  }
  const glossaryKeys = new Set([
    ...Object.keys(MODEL_GLOSSARY_FIELDS),
    ...Object.values(MODEL_GLOSSARY).flatMap(group => Object.keys(group)),
    ...railContractKeys(),
  ])
  const offered = new Set<string>()

  // Pass 1: this request's own legacy call symbols (what the 23 legacy tools let the model type).
  const tools = Array.isArray(input.tools) ? input.tools : []
  function collectIdentifiers(node: unknown, parent: string | null): void {
    if (Array.isArray(node)) {
      node.forEach(entry => {
        if (typeof entry === 'string' && parent !== null && ['enum', 'required'].includes(parent)) offered.add(entry.toLowerCase())
        else collectIdentifiers(entry, parent)
      })
    } else if (isRecord(node)) {
      for (const [key, value] of Object.entries(node)) {
        if (parent !== null && IDENTIFIER_PARENTS.has(parent)) offered.add(key.toLowerCase())
        if (typeof value === 'string' && ['const', 'default'].includes(key)) offered.add(value.toLowerCase())
        collectIdentifiers(value, parent !== null && IDENTIFIER_PARENTS.has(parent) ? null : key)
      }
    }
  }
  for (const tool of tools) {
    const part = toolParts(tool)
    if (part.name) offered.add(part.name.toLowerCase())
    collectIdentifiers(part.schema, null)
  }

  const regionStrings: Record<string, number> = Object.create(null)
  const excluded = { assistant_messages: 0, result_value_strings: 0 }
  const findings: Finding[] = []
  const counts: Record<string, Record<HitClass, number>> = Object.create(null)
  const distinct: Record<string, Record<HitClass, Set<string>>> = Object.create(null)

  function record(region: Region, name: string, kinds: Set<Kind>, location: string, offset: number): void {
    const lower = name.toLowerCase()
    const hitClass: HitClass = glossaryKeys.has(lower) ? 'glossary_key'
      : offered.has(lower) ? 'vertragssymbol' : 'unexplained'
    counts[region] ??= { glossary_key: 0, vertragssymbol: 0, unexplained: 0 }
    distinct[region] ??= { glossary_key: new Set(), vertragssymbol: new Set(), unexplained: new Set() }
    counts[region][hitClass]++
    distinct[region][hitClass].add(lower)
    if (hitClass === 'unexplained' && (GATED as readonly string[]).includes(region)) {
      findings.push({ name: lower, kinds: [...kinds].sort(), region, location, offset })
    }
  }
  /** identifier=true: the string is a field name, parameter/enum identifier or reference prefix. */
  function examine(text: string, region: Region, location: string, identifier: boolean): void {
    regionStrings[region] = (regionStrings[region] ?? 0) + 1
    // Tokenisation is a diagnostic, never an intent/permission classifier.
    for (const token of text.matchAll(TOKEN)) {
      const kinds = byName.get(token[0].toLowerCase())
      if (!kinds) continue
      const isHit = token[0].includes('_') ? true : identifier && kinds.has('table')
      if (isHit) record(region, token[0], kinds, location, token.index ?? 0)
    }
  }

  // Tool definitions: descriptions are system-owned prose; schema keys/enums are call identifiers.
  tools.forEach((tool, toolIndex) => {
    const part = toolParts(tool)
    const where = `$/tools/${toolIndex}`
    if (part.name) examine(part.name, 'tool_identifier', where, true)
    if (part.description) examine(part.description, 'tool_description', where, false)
    function schema(node: unknown, parent: string | null, path: string): void {
      if (Array.isArray(node)) {
        node.forEach((entry, index) => {
          if (typeof entry === 'string') {
            if (parent !== null && ['enum', 'required'].includes(parent)) examine(entry, 'tool_identifier', `${path}/${index}`, true)
            else if (parent === 'examples') examine(entry, 'tool_description', `${path}/${index}`, false)
          } else schema(entry, parent, `${path}/${index}`)
        })
      } else if (isRecord(node)) {
        Object.entries(node).forEach(([key, value], index) => {
          const here = `${path}/${index}`
          if (parent !== null && IDENTIFIER_PARENTS.has(parent)) examine(key, 'tool_identifier', here, true)
          if (typeof value === 'string') {
            if (key === 'description' || key === 'title') examine(value, 'tool_description', here, false)
            else if (key === 'const' || key === 'default') examine(value, 'tool_identifier', here, true)
          } else schema(value, parent !== null && IDENTIFIER_PARENTS.has(parent) ? null : key, here)
        })
      }
    }
    schema(part.schema, null, `${where}/schema`)
  })

  // Messages.
  function carrier(node: unknown, location: string, depth: number): void {
    if (Array.isArray(node)) node.forEach((entry, index) => carrier(entry, `${location}/${index}`, depth))
    else if (isRecord(node)) {
      Object.entries(node).forEach(([key, value], index) => {
        const here = `${location}/${index}`
        // Structural ordinals only: arbitrary property names are never printed.
        examine(key, 'result_field_name', here, true)
        carrier(value, here, depth)
      })
    } else if (typeof node === 'string') {
      const nested = depth < 3 ? tryParseJson(node) : undefined
      if (nested !== undefined) { carrier(nested, location, depth + 1); return }
      const prefix = node.match(REFERENCE_PREFIX)
      if (prefix) { examine(prefix[1], 'result_reference_prefix', location, true); return }
      excluded.result_value_strings++
    }
  }
  const messages = input.messages as Array<Record<string, unknown>>
  messages.forEach((message, index) => {
    const where = `$/messages/${index}`
    if (message.role === 'system') {
      messageText(message.content).forEach(text => examine(text, 'system_prompt', where, false))
    } else if (message.role === 'assistant') {
      excluded.assistant_messages++
    } else {
      for (const text of messageText(message.content)) {
        const whole = tryParseJson(text)
        if (whole !== undefined) { carrier(whole, where, 0); continue }
        const marker = text.indexOf('Result payload:')
        const payload = marker >= 0 ? tryParseJson(text.slice(marker + 'Result payload:'.length)) : undefined
        if (payload !== undefined) {
          examine(text.slice(0, marker), 'message_text', where, false)
          carrier(payload, where, 0)
        } else examine(text, 'message_text', where, false)
      }
    }
  })

  const gatedExamined = GATED.reduce((sum, region) => sum + (regionStrings[region] ?? 0), 0)
  if (gatedExamined === 0) throw new Error('B57_AUDIT_MODEL_INPUT_EMPTY')
  const unexplained = GATED.reduce((sum, region) => sum + (counts[region]?.unexplained ?? 0), 0)
  const regions: Record<string, unknown> = {}
  for (const region of [...GATED, ...INFORMATIONAL]) {
    const regionDistinct = distinct[region]
    regions[region] = {
      gated: (GATED as readonly string[]).includes(region),
      strings_examined: regionStrings[region] ?? 0,
      hits: counts[region] ?? { glossary_key: 0, vertragssymbol: 0, unexplained: 0 },
      distinct: regionDistinct ? {
        glossary_key: [...regionDistinct.glossary_key].sort(),
        vertragssymbol: [...regionDistinct.vertragssymbol].sort(),
        unexplained: [...regionDistinct.unexplained].sort(),
      } : { glossary_key: [], vertragssymbol: [], unexplained: [] },
    }
  }
  return {
    schema: 'sara.b57.db-name-audit.v2',
    passed: unexplained === 0,
    rule: 'tables + underscore columns; single-word tables only as identifiers; system-owned text only',
    metrics: {
      // Run-level figure, not derivable from one provider request. Reported, never gated.
      form_error_rounds_per_run: {
        measured: false,
        reason: 'needs run-level data (extra model rounds after a form error); measured with the 5.43 measures',
        baseline: 'form errors 5.6 % over 7 days (321 of 5,729 steps)',
        direction_target: 0,
      },
    },
    database_names: names.length,
    names_in_scope: namesInScope,
    vertragssymbole_offered: offered.size,
    unexplained_matches: unexplained,
    excluded,
    regions,
    findings,
  }
}

try {
  const options = argumentsFrom(process.argv.slice(2))
  const input: unknown = JSON.parse(readFileSync(options.input, 'utf8'))
  if (!isRecord(input) || !Array.isArray(input.messages) || input.messages.length === 0 ||
      !input.messages.every(message => isRecord(message) && typeof message.role === 'string' &&
        Object.hasOwn(message, 'content'))) {
    throw new Error('B57_AUDIT_PROVIDER_REQUEST_REQUIRED')
  }
  const result = audit(input, readNames(options.names))
  const serialized = JSON.stringify(result, null, 2) + '\n'
  if (options.output) writeFileSync(options.output, serialized, { mode: 0o600 })
  else process.stdout.write(serialized)
  if (!result.passed) process.exitCode = 1
} catch (error) {
  // Parse/fs errors may include input or paths; print only our controlled error codes.
  const code = error instanceof Error && error.message.startsWith('B57_AUDIT_')
    ? error.message : 'B57_AUDIT_INPUT_UNREADABLE'
  process.stderr.write(code + '\n')
  process.exitCode = 2
}
