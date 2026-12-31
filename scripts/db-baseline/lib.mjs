import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export const COMPONENT_SCHEMA = 'sara.db-baseline.component.v1'
export const MANIFEST_SCHEMA = 'sara.db-baseline.manifest.v1'
export const INVENTORY_SCHEMA = 'sara.db-baseline.schema-inventory.v1'
export const DIFF_SCHEMA = 'sara.db-baseline.schema-diff.v1'
export const REHEARSAL_PLAN_SCHEMA = 'sara.db-baseline.rehearsal-plan.v1'
export const TEST_DATABASE_IDENTITY = 'sara-local-postgres-test-v1'
export const TEST_DATABASE_PORT = '25432'
export const LIVE_DATABASE_PORT = '54322'

const COMPONENT_KINDS = new Set([
  'platform-prerequisites',
  'application-schema',
  'security-bootstrap',
  'reference-seeds',
  'migration-ledger',
  'forward-migrations',
])

const DATA_POLICIES = new Set(['ddl-only', 'metadata-only', 'reference-data', 'forward-migration'])

const TEXT_EXTENSIONS = new Set(['.json', '.md', '.sql', '.txt', '.yaml', '.yml'])
const TOP_LEVEL_DML = new Set(['COPY', 'DELETE', 'INSERT', 'MERGE', 'TRUNCATE', 'UPDATE'])

function fail(message) {
  throw new Error(message)
}

export function sha256(input) {
  return createHash('sha256').update(input).digest('hex')
}

function sortRecursively(value) {
  if (Array.isArray(value)) return value.map(sortRecursively)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, sortRecursively(child)])
    )
  }
  return value
}

export function canonicalJson(value) {
  return JSON.stringify(sortRecursively(value))
}

export function prettyJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

export function writeFileAtomic(path, content) {
  const outputPath = resolve(path)
  mkdirSync(dirname(outputPath), { recursive: true })
  const temporaryPath = `${outputPath}.tmp.${process.pid}`
  try {
    writeFileSync(temporaryPath, content, { encoding: 'utf8', mode: 0o644, flag: 'wx' })
    renameSync(temporaryPath, outputPath)
  } catch (error) {
    try {
      unlinkSync(temporaryPath)
    } catch {
      // The temporary file may not have been created.
    }
    throw error
  }
}

function normalizedRelativePath(path, label) {
  if (typeof path !== 'string' || path.length === 0) fail(`${label} must be a non-empty path`)
  if (isAbsolute(path)) fail(`${label} must be relative to the component root: ${path}`)
  const normalized = path.replaceAll('\\', '/')
  const parts = normalized.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    fail(`${label} contains an unsafe path segment: ${path}`)
  }
  return normalized
}

export function assertContainedRegularFile(rootPath, relativePath, label) {
  const root = realpathSync(resolve(rootPath))
  const normalized = normalizedRelativePath(relativePath, label)
  const candidate = resolve(root, normalized)
  const lexicalRelative = relative(root, candidate)
  if (
    lexicalRelative === '' ||
    lexicalRelative === '..' ||
    lexicalRelative.startsWith(`..${sep}`) ||
    isAbsolute(lexicalRelative)
  ) {
    fail(`${label} escapes the component root: ${relativePath}`)
  }
  const stats = lstatSync(candidate)
  if (stats.isSymbolicLink()) fail(`${label} must not be a symbolic link: ${relativePath}`)
  if (!stats.isFile()) fail(`${label} must be a regular file: ${relativePath}`)
  const realCandidate = realpathSync(candidate)
  const realRelative = relative(root, realCandidate)
  if (realRelative === '..' || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
    fail(`${label} resolves outside the component root: ${relativePath}`)
  }
  return { absolutePath: realCandidate, relativePath: normalized }
}

function requiredString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} must be a non-empty string`)
  return value.trim()
}

function validateStringArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} must be an array`)
  const normalized = value.map((entry, index) => requiredString(entry, `${label}[${index}]`))
  if (new Set(normalized).size !== normalized.length) fail(`${label} contains duplicate entries`)
  return normalized.sort()
}

export function validateComponentDescriptor(raw, descriptorPath = '<memory>') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`component descriptor must be an object: ${descriptorPath}`)
  }
  const allowedKeys = new Set([
    'schema',
    'id',
    'kind',
    'order',
    'data_policy',
    'requires',
    'provenance',
    'files',
  ])
  const unknownKeys = Object.keys(raw)
    .filter((key) => !allowedKeys.has(key))
    .sort()
  if (unknownKeys.length > 0) {
    fail(
      `component descriptor contains unknown fields in ${descriptorPath}: ${unknownKeys.join(', ')}`
    )
  }
  if (raw.schema !== COMPONENT_SCHEMA) {
    fail(`unsupported component descriptor schema in ${descriptorPath}`)
  }
  const id = requiredString(raw.id, `${descriptorPath}.id`)
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(id)) {
    fail(`component id must be lowercase kebab-case: ${id}`)
  }
  const kind = requiredString(raw.kind, `${descriptorPath}.kind`)
  if (!COMPONENT_KINDS.has(kind)) fail(`unsupported component kind: ${kind}`)
  if (!Number.isSafeInteger(raw.order) || raw.order < 0 || raw.order > 9999) {
    fail(`component order must be an integer from 0 through 9999: ${id}`)
  }
  const dataPolicy = requiredString(raw.data_policy, `${descriptorPath}.data_policy`)
  if (!DATA_POLICIES.has(dataPolicy)) fail(`unsupported data policy: ${dataPolicy}`)
  const files = validateStringArray(raw.files, `${descriptorPath}.files`).map((file) =>
    normalizedRelativePath(file, `${descriptorPath}.files`)
  )
  if (files.length === 0) fail(`component must list at least one file: ${id}`)
  const requires = validateStringArray(raw.requires ?? [], `${descriptorPath}.requires`)
  const provenance = validateStringArray(raw.provenance ?? [], `${descriptorPath}.provenance`)
  if (requires.includes(id)) fail(`component cannot require itself: ${id}`)
  return {
    schema: COMPONENT_SCHEMA,
    id,
    kind,
    order: raw.order,
    data_policy: dataPolicy,
    requires,
    provenance,
    files,
  }
}

function extensionOf(path) {
  const finalSegment = path.split('/').at(-1) ?? ''
  const dot = finalSegment.lastIndexOf('.')
  return dot >= 0 ? finalSegment.slice(dot).toLowerCase() : ''
}

function isPlaceholderSecret(value) {
  const normalized = value.trim().replace(/^['"]|['"]$/g, '')
  return (
    normalized === '' ||
    /^(?:<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\})$/.test(normalized) ||
    /^(?:change-?me|dummy|example|placeholder|redacted|test|unset)$/i.test(normalized)
  )
}

export function findSecretLikeMaterial(text, path = '<memory>') {
  const findings = []
  const patterns = [
    ['private-key', /-----BEGIN (?:ENCRYPTED |RSA |EC |OPENSSH )?PRIVATE KEY-----/g],
    ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
    ['credential-url', /\bpostgres(?:ql)?:\/\/[^:\s/@]+:[^@\s/]+@/gi],
    ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
    ['openai-key', /\bsk-[A-Za-z0-9_-]{20,}\b/g],
    ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g],
    ['supabase-secret', /\bsb_secret_[A-Za-z0-9_-]{20,}\b/g],
  ]
  for (const [kind, pattern] of patterns) {
    if (pattern.test(text)) findings.push({ path, kind })
  }

  const literalAssignment =
    /(?:["']?)(api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|password|private[_-]?key)(?:["']?)\s*(?:=|:)\s*(["'][^"'\r\n]{6,}["']|[A-Za-z0-9_+./=-]{12,})/gi
  for (const match of text.matchAll(literalAssignment)) {
    const value = match[2]
    if (!isPlaceholderSecret(value)) {
      findings.push({ path, kind: `literal-${match[1].toLowerCase().replaceAll('_', '-')}` })
    }
  }

  return findings
    .sort((left, right) => `${left.path}:${left.kind}`.localeCompare(`${right.path}:${right.kind}`))
    .filter(
      (finding, index, all) =>
        index === 0 || finding.path !== all[index - 1].path || finding.kind !== all[index - 1].kind
    )
}

function consumeDollarTag(sql, index) {
  if (sql[index] !== '$') return null
  const tail = sql.slice(index)
  const match = tail.match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)
  return match?.[0] ?? null
}

export function splitSqlStatements(sql, source = '<memory>') {
  const statements = []
  let current = ''
  let state = 'normal'
  let dollarTag = ''
  let blockDepth = 0

  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index]
    const next = sql[index + 1] ?? ''

    if (state === 'line-comment') {
      if (character === '\n') {
        current += ' '
        state = 'normal'
      }
      continue
    }

    if (state === 'block-comment') {
      if (character === '/' && next === '*') {
        blockDepth += 1
        index += 1
      } else if (character === '*' && next === '/') {
        blockDepth -= 1
        index += 1
        if (blockDepth === 0) {
          current += ' '
          state = 'normal'
        }
      }
      continue
    }

    if (state === 'single-quote') {
      current += character
      if (character === "'" && next === "'") {
        current += next
        index += 1
      } else if (character === "'") {
        state = 'normal'
      }
      continue
    }

    if (state === 'double-quote') {
      current += character
      if (character === '"' && next === '"') {
        current += next
        index += 1
      } else if (character === '"') {
        state = 'normal'
      }
      continue
    }

    if (state === 'dollar-quote') {
      if (sql.startsWith(dollarTag, index)) {
        current += dollarTag
        index += dollarTag.length - 1
        state = 'normal'
      } else {
        current += character
      }
      continue
    }

    if (character === '-' && next === '-') {
      state = 'line-comment'
      index += 1
      continue
    }
    if (character === '/' && next === '*') {
      state = 'block-comment'
      blockDepth = 1
      index += 1
      continue
    }
    if (character === "'") {
      current += character
      state = 'single-quote'
      continue
    }
    if (character === '"') {
      current += character
      state = 'double-quote'
      continue
    }
    const possibleDollarTag = consumeDollarTag(sql, index)
    if (possibleDollarTag) {
      current += possibleDollarTag
      dollarTag = possibleDollarTag
      state = 'dollar-quote'
      index += possibleDollarTag.length - 1
      continue
    }
    if (character === ';') {
      if (current.trim()) statements.push(current.trim())
      current = ''
      continue
    }
    current += character
  }

  if (state !== 'normal' && state !== 'line-comment') {
    fail(`unparseable SQL in ${source}: unterminated ${state}`)
  }
  if (blockDepth !== 0) fail(`unparseable SQL in ${source}: unterminated block comment`)
  if (current.trim()) statements.push(current.trim())
  return statements
}

function sqlTokensOutsideLiterals(statement, source) {
  const stripped = []
  let state = 'normal'
  let dollarTag = ''
  let blockDepth = 0

  for (let index = 0; index < statement.length; index += 1) {
    const character = statement[index]
    const next = statement[index + 1] ?? ''
    if (state === 'line-comment') {
      if (character === '\n') state = 'normal'
      stripped.push(' ')
      continue
    }
    if (state === 'block-comment') {
      if (character === '/' && next === '*') {
        blockDepth += 1
        stripped.push(' ', ' ')
        index += 1
      } else if (character === '*' && next === '/') {
        blockDepth -= 1
        stripped.push(' ', ' ')
        index += 1
        if (blockDepth === 0) state = 'normal'
      } else {
        stripped.push(' ')
      }
      continue
    }
    if (state === 'single-quote') {
      stripped.push(' ')
      if (character === "'" && next === "'") {
        stripped.push(' ')
        index += 1
      } else if (character === "'") {
        state = 'normal'
      }
      continue
    }
    if (state === 'double-quote') {
      stripped.push(' ')
      if (character === '"' && next === '"') {
        stripped.push(' ')
        index += 1
      } else if (character === '"') {
        state = 'normal'
      }
      continue
    }
    if (state === 'dollar-quote') {
      if (statement.startsWith(dollarTag, index)) {
        stripped.push(...' '.repeat(dollarTag.length))
        index += dollarTag.length - 1
        state = 'normal'
      } else {
        stripped.push(' ')
      }
      continue
    }

    if (character === '-' && next === '-') {
      stripped.push(' ', ' ')
      index += 1
      state = 'line-comment'
    } else if (character === '/' && next === '*') {
      stripped.push(' ', ' ')
      index += 1
      state = 'block-comment'
      blockDepth = 1
    } else if (character === "'") {
      stripped.push(' ')
      state = 'single-quote'
    } else if (character === '"') {
      stripped.push(' ')
      state = 'double-quote'
    } else {
      const possibleDollarTag = consumeDollarTag(statement, index)
      if (possibleDollarTag) {
        stripped.push(...' '.repeat(possibleDollarTag.length))
        dollarTag = possibleDollarTag
        state = 'dollar-quote'
        index += possibleDollarTag.length - 1
      } else {
        stripped.push(character)
      }
    }
  }

  if (state !== 'normal' && state !== 'line-comment') {
    fail(`unparseable SQL in ${source}: unterminated ${state}`)
  }

  const tokens = []
  let depth = 0
  const tokenPattern = /[A-Za-z_][A-Za-z0-9_$]*|[()]/g
  for (const match of stripped.join('').matchAll(tokenPattern)) {
    if (match[0] === '(') {
      depth += 1
    } else if (match[0] === ')') {
      depth -= 1
      if (depth < 0) fail(`unparseable SQL in ${source}: unmatched closing parenthesis`)
    } else {
      tokens.push({ value: match[0].toUpperCase(), depth })
    }
  }
  if (depth !== 0) fail(`unparseable SQL in ${source}: unmatched opening parenthesis`)
  return tokens
}

export function findTopLevelDataStatements(sql, source = '<memory>') {
  const findings = []
  const statements = splitSqlStatements(sql, source)
  for (let index = 0; index < statements.length; index += 1) {
    const tokens = sqlTokensOutsideLiterals(statements[index], source)
    const first = tokens.find((token) => token.depth === 0)?.value
    let operation = TOP_LEVEL_DML.has(first) ? first : null
    if (first === 'WITH') {
      operation = tokens.find((token) => TOP_LEVEL_DML.has(token.value))?.value ?? null
    }
    if (operation) findings.push({ statement: index + 1, operation })
  }
  return findings
}

export function assertArtifactPolicy({ descriptor, rootPath }) {
  const validated = validateComponentDescriptor(descriptor)
  const files = []
  const violations = []
  for (const file of validated.files) {
    const resolved = assertContainedRegularFile(rootPath, file, `component ${validated.id} file`)
    const bytes = readFileSync(resolved.absolutePath)
    if (bytes.includes(0)) {
      violations.push({ path: file, kind: 'binary-nul' })
      continue
    }
    const extension = extensionOf(file)
    if (!TEXT_EXTENSIONS.has(extension)) {
      violations.push({ path: file, kind: 'unreviewed-file-type' })
      continue
    }
    const text = bytes.toString('utf8')
    violations.push(...findSecretLikeMaterial(text, file))
    if (validated.data_policy === 'ddl-only' && extension === '.sql') {
      for (const finding of findTopLevelDataStatements(text, file)) {
        violations.push({
          path: file,
          kind: 'top-level-data-statement',
          operation: finding.operation,
          statement: finding.statement,
        })
      }
    }
    if (validated.data_policy === 'metadata-only' && extension === '.sql') {
      violations.push({ path: file, kind: 'sql-disallowed-for-metadata' })
    }
    files.push({
      path: file,
      bytes: bytes.length,
      sha256: sha256(bytes),
    })
  }
  violations.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)))
  if (violations.length > 0) {
    const detail = violations.map((violation) => canonicalJson(violation)).join(', ')
    fail(`artifact policy rejected component ${validated.id}: ${detail}`)
  }
  return {
    descriptor: validated,
    files: files.sort((left, right) => left.path.localeCompare(right.path)),
    assertions: {
      no_secret_like_material: true,
      data_policy: validated.data_policy,
      top_level_data_statements: 0,
    },
  }
}

function readDescriptor(rootPath, descriptorPath) {
  const resolved = assertContainedRegularFile(rootPath, descriptorPath, 'component descriptor')
  let raw
  try {
    raw = JSON.parse(readFileSync(resolved.absolutePath, 'utf8'))
  } catch (error) {
    fail(`invalid JSON component descriptor ${descriptorPath}: ${error.message}`)
  }
  return {
    descriptorPath: resolved.relativePath,
    descriptor: validateComponentDescriptor(raw, descriptorPath),
  }
}

export function buildManifest({ rootPath, descriptorPaths }) {
  if (!Array.isArray(descriptorPaths) || descriptorPaths.length === 0) {
    fail('at least one explicit component descriptor is required')
  }
  const uniqueDescriptorPaths = [...new Set(descriptorPaths)]
  if (uniqueDescriptorPaths.length !== descriptorPaths.length) {
    fail('duplicate component descriptor paths are not allowed')
  }
  const components = uniqueDescriptorPaths.map((descriptorPath) => {
    const { descriptorPath: normalizedDescriptorPath, descriptor } = readDescriptor(
      rootPath,
      descriptorPath
    )
    const assertion = assertArtifactPolicy({ descriptor, rootPath })
    const descriptorBytes = readFileSync(
      assertContainedRegularFile(rootPath, normalizedDescriptorPath, 'component descriptor')
        .absolutePath
    )
    const descriptorSecretFindings = findSecretLikeMaterial(
      descriptorBytes.toString('utf8'),
      normalizedDescriptorPath
    )
    if (descriptorSecretFindings.length > 0) {
      fail(
        `artifact policy rejected component ${descriptor.id} descriptor: ${descriptorSecretFindings
          .map((finding) => canonicalJson(finding))
          .join(', ')}`
      )
    }
    const componentWithoutDigest = {
      id: descriptor.id,
      kind: descriptor.kind,
      order: descriptor.order,
      data_policy: descriptor.data_policy,
      requires: descriptor.requires,
      provenance: descriptor.provenance,
      descriptor: {
        path: normalizedDescriptorPath,
        bytes: descriptorBytes.length,
        sha256: sha256(descriptorBytes),
      },
      files: assertion.files,
      assertions: assertion.assertions,
    }
    return {
      ...componentWithoutDigest,
      sha256: sha256(canonicalJson(componentWithoutDigest)),
    }
  })
  components.sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
  const ids = new Set()
  const orders = new Set()
  for (const component of components) {
    if (ids.has(component.id)) fail(`duplicate component id: ${component.id}`)
    ids.add(component.id)
    if (orders.has(component.order)) fail(`duplicate component order: ${component.order}`)
    orders.add(component.order)
  }
  for (const component of components) {
    for (const requirement of component.requires) {
      if (!ids.has(requirement)) {
        fail(`component ${component.id} requires missing component ${requirement}`)
      }
      const required = components.find((candidate) => candidate.id === requirement)
      if (required.order >= component.order) {
        fail(`component ${component.id} requires non-earlier component ${requirement}`)
      }
    }
  }
  const manifestWithoutDigest = {
    schema: MANIFEST_SCHEMA,
    components,
  }
  return {
    ...manifestWithoutDigest,
    sha256: sha256(canonicalJson(manifestWithoutDigest)),
  }
}

function normalizeSqlStatement(statement) {
  let output = ''
  let state = 'normal'
  let dollarTag = ''
  let pendingWhitespace = false

  const append = (value) => {
    if (pendingWhitespace && output && !output.endsWith(' ')) output += ' '
    output += value
    pendingWhitespace = false
  }

  for (let index = 0; index < statement.length; index += 1) {
    const character = statement[index]
    const next = statement[index + 1] ?? ''
    if (state === 'single-quote') {
      output += character
      if (character === "'" && next === "'") {
        output += next
        index += 1
      } else if (character === "'") {
        state = 'normal'
      }
      continue
    }
    if (state === 'double-quote') {
      output += character
      if (character === '"' && next === '"') {
        output += next
        index += 1
      } else if (character === '"') {
        state = 'normal'
      }
      continue
    }
    if (state === 'dollar-quote') {
      if (statement.startsWith(dollarTag, index)) {
        output += dollarTag
        index += dollarTag.length - 1
        state = 'normal'
      } else {
        output += character
      }
      continue
    }
    if (character === "'") {
      append(character)
      state = 'single-quote'
    } else if (character === '"') {
      append(character)
      state = 'double-quote'
    } else {
      const possibleDollarTag = consumeDollarTag(statement, index)
      if (possibleDollarTag) {
        append(possibleDollarTag)
        dollarTag = possibleDollarTag
        state = 'dollar-quote'
        index += possibleDollarTag.length - 1
      } else if (/\s/.test(character)) {
        pendingWhitespace = true
      } else {
        append(character)
      }
    }
  }
  return output.trim()
}

const SQL_NAME = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*))?`

function classifyStatement(statement) {
  const cases = [
    {
      kind: 'schema',
      pattern: new RegExp(`^CREATE SCHEMA(?: IF NOT EXISTS)? (${SQL_NAME})\\b`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'extension',
      pattern: new RegExp(`^CREATE EXTENSION(?: IF NOT EXISTS)? (${SQL_NAME})\\b`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'table',
      pattern: new RegExp(
        `^CREATE (?:UNLOGGED |TEMP(?:ORARY)? )?TABLE(?: IF NOT EXISTS)? (${SQL_NAME})\\b`,
        'i'
      ),
      identity: (match) => match[1],
    },
    {
      kind: 'materialized-view',
      pattern: new RegExp(`^CREATE MATERIALIZED VIEW (${SQL_NAME})\\b`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'view',
      pattern: new RegExp(`^CREATE(?: OR REPLACE)? VIEW (${SQL_NAME})\\b`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'sequence',
      pattern: new RegExp(`^CREATE SEQUENCE(?: IF NOT EXISTS)? (${SQL_NAME})\\b`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'type',
      pattern: new RegExp(`^CREATE TYPE (${SQL_NAME})\\b`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'domain',
      pattern: new RegExp(`^CREATE DOMAIN (${SQL_NAME})\\b`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'function',
      pattern: new RegExp(`^CREATE(?: OR REPLACE)? FUNCTION (${SQL_NAME}\\s*\\([^)]*\\))`, 'i'),
      identity: (match) => match[1].replace(/\s+/g, ' '),
    },
    {
      kind: 'procedure',
      pattern: new RegExp(`^CREATE(?: OR REPLACE)? PROCEDURE (${SQL_NAME}\\s*\\([^)]*\\))`, 'i'),
      identity: (match) => match[1].replace(/\s+/g, ' '),
    },
    {
      kind: 'index',
      pattern: new RegExp(`^CREATE(?: UNIQUE)? INDEX(?: CONCURRENTLY)? (${SQL_NAME})\\b`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'trigger',
      pattern: new RegExp(
        `^CREATE(?: OR REPLACE)? TRIGGER (${SQL_NAME}).*? ON (${SQL_NAME})\\b`,
        'i'
      ),
      identity: (match) => `${match[2]}/${match[1]}`,
    },
    {
      kind: 'policy',
      pattern: new RegExp(`^CREATE POLICY (${SQL_NAME}) ON (${SQL_NAME})\\b`, 'i'),
      identity: (match) => `${match[2]}/${match[1]}`,
    },
    {
      kind: 'constraint',
      pattern: new RegExp(
        `^ALTER TABLE(?: ONLY)? (${SQL_NAME}) ADD CONSTRAINT (${SQL_NAME})\\b`,
        'i'
      ),
      identity: (match) => `${match[1]}/${match[2]}`,
    },
    {
      kind: 'rls-enable',
      pattern: new RegExp(`^ALTER TABLE(?: ONLY)? (${SQL_NAME}) ENABLE ROW LEVEL SECURITY$`, 'i'),
      identity: (match) => match[1],
    },
    {
      kind: 'rls-force',
      pattern: new RegExp(`^ALTER TABLE(?: ONLY)? (${SQL_NAME}) FORCE ROW LEVEL SECURITY$`, 'i'),
      identity: (match) => match[1],
    },
  ]
  for (const candidate of cases) {
    const match = statement.match(candidate.pattern)
    if (match) {
      const identity = candidate.identity(match)
      return { kind: candidate.kind, identity, key: `${candidate.kind}:${identity}` }
    }
  }
  return null
}

function ignoredSessionStatement(statement) {
  return (
    /^SET\b/i.test(statement) ||
    /^SELECT pg_catalog\.set_config\(/i.test(statement) ||
    /^\\(?:un)?restrict\b/i.test(statement)
  )
}

export function buildSchemaInventory({ sql, sourceSha256 = null }) {
  const statements = splitSqlStatements(sql)
  const grouped = new Map()
  let ignoredStatements = 0
  for (const rawStatement of statements) {
    const normalized = normalizeSqlStatement(rawStatement)
    if (ignoredSessionStatement(normalized)) {
      ignoredStatements += 1
      continue
    }
    const classified = classifyStatement(normalized)
    const statementSha = sha256(normalized)
    const record = classified ?? {
      kind: 'statement',
      identity: statementSha,
      key: `statement:${statementSha}`,
    }
    const existing = grouped.get(record.key) ?? {
      key: record.key,
      kind: record.kind,
      identity: record.identity,
      statement_sha256: [],
    }
    existing.statement_sha256.push(statementSha)
    grouped.set(record.key, existing)
  }
  const entries = [...grouped.values()]
    .map((entry) => {
      entry.statement_sha256.sort()
      return {
        ...entry,
        statement_count: entry.statement_sha256.length,
        sha256: sha256(canonicalJson(entry.statement_sha256)),
      }
    })
    .sort((left, right) => left.key.localeCompare(right.key))
  const inventoryWithoutDigest = {
    schema: INVENTORY_SCHEMA,
    source_sha256: sourceSha256 ?? sha256(Buffer.from(sql)),
    ignored_session_statements: ignoredStatements,
    entries,
  }
  return {
    ...inventoryWithoutDigest,
    sha256: sha256(canonicalJson(inventoryWithoutDigest)),
  }
}

function validateInventory(inventory, label) {
  if (!inventory || inventory.schema !== INVENTORY_SCHEMA || !Array.isArray(inventory.entries)) {
    fail(`${label} is not a ${INVENTORY_SCHEMA} document`)
  }
  if (!/^[a-f0-9]{64}$/.test(inventory.source_sha256 ?? '')) {
    fail(`${label} source checksum is invalid`)
  }
  if (!Number.isSafeInteger(inventory.ignored_session_statements)) {
    fail(`${label} ignored statement count is invalid`)
  }
  const keys = new Set()
  for (const entry of inventory.entries) {
    if (
      typeof entry?.key !== 'string' ||
      typeof entry?.kind !== 'string' ||
      typeof entry?.identity !== 'string' ||
      !/^[a-f0-9]{64}$/.test(entry?.sha256 ?? '')
    ) {
      fail(`${label} contains an invalid inventory entry`)
    }
    if (keys.has(entry.key)) fail(`${label} contains duplicate key ${entry.key}`)
    keys.add(entry.key)
  }
  const withoutDigest = {
    schema: inventory.schema,
    source_sha256: inventory.source_sha256,
    ignored_session_statements: inventory.ignored_session_statements,
    entries: inventory.entries,
  }
  if (sha256(canonicalJson(withoutDigest)) !== inventory.sha256) {
    fail(`${label} checksum does not match its content`)
  }
  return inventory
}

function diffEntry(entry) {
  return {
    key: entry.key,
    kind: entry.kind,
    identity: entry.identity,
    sha256: entry.sha256,
  }
}

export function diffSchemaInventories(expectedInput, actualInput) {
  const expected = validateInventory(expectedInput, 'expected inventory')
  const actual = validateInventory(actualInput, 'actual inventory')
  const expectedByKey = new Map(expected.entries.map((entry) => [entry.key, entry]))
  const actualByKey = new Map(actual.entries.map((entry) => [entry.key, entry]))
  const missing = []
  const extra = []
  const changed = []

  for (const [key, expectedEntry] of expectedByKey) {
    const actualEntry = actualByKey.get(key)
    if (!actualEntry) {
      missing.push(diffEntry(expectedEntry))
    } else if (expectedEntry.sha256 !== actualEntry.sha256) {
      changed.push({
        key,
        kind: expectedEntry.kind,
        identity: expectedEntry.identity,
        expected_sha256: expectedEntry.sha256,
        actual_sha256: actualEntry.sha256,
      })
    }
  }
  for (const [key, actualEntry] of actualByKey) {
    if (!expectedByKey.has(key)) extra.push(diffEntry(actualEntry))
  }
  const sorter = (left, right) => left.key.localeCompare(right.key)
  missing.sort(sorter)
  extra.sort(sorter)
  changed.sort(sorter)
  const reportWithoutDigest = {
    schema: DIFF_SCHEMA,
    expected_sha256: expected.sha256,
    actual_sha256: actual.sha256,
    equivalent: missing.length === 0 && extra.length === 0 && changed.length === 0,
    summary: {
      missing: missing.length,
      extra: extra.length,
      changed: changed.length,
    },
    missing,
    extra,
    changed,
  }
  return {
    ...reportWithoutDigest,
    sha256: sha256(canonicalJson(reportWithoutDigest)),
  }
}

function databaseNameFromUrl(url) {
  const databaseName = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  if (!databaseName || databaseName.includes('/'))
    fail('database URL must name exactly one database')
  return databaseName
}

export function validateDatabaseTarget({ databaseUrl, observedIdentity }) {
  const target = validateDatabaseUrl(databaseUrl)
  if (observedIdentity !== TEST_DATABASE_IDENTITY) {
    fail('database is missing the required observed test-server identity')
  }
  return {
    ...target,
    identity: TEST_DATABASE_IDENTITY,
  }
}

export function validateManifest(manifest) {
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.components)) {
    fail(`manifest is not a ${MANIFEST_SCHEMA} document`)
  }
  if (!/^[a-f0-9]{64}$/.test(manifest.sha256 ?? '')) fail('manifest checksum is invalid')
  const withoutDigest = { schema: manifest.schema, components: manifest.components }
  if (sha256(canonicalJson(withoutDigest)) !== manifest.sha256) {
    fail('manifest checksum does not match its content')
  }
  return manifest
}

export function verifyManifestFiles({ rootPath, manifest: rawManifest }) {
  const manifest = validateManifest(rawManifest)
  const rebuilt = buildManifest({
    rootPath,
    descriptorPaths: manifest.components.map((component) => component.descriptor.path),
  })
  if (canonicalJson(rebuilt) !== canonicalJson(manifest)) {
    fail('baseline manifest does not match its descriptors and exact artifact bytes')
  }
  return manifest
}

export function validateDatabaseUrl(databaseUrl) {
  let parsed
  try {
    parsed = new URL(requiredString(databaseUrl, 'database URL'))
  } catch {
    fail('database URL is invalid')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    fail('database URL must use postgres or postgresql')
  }
  if (!parsed.username || !parsed.password) {
    fail('database URL must include isolated administrative credentials')
  }
  if (parsed.search || parsed.hash) {
    fail('database URL query parameters and fragments are not allowed')
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
    fail(`database target must be loopback, received ${hostname}`)
  }
  const port = parsed.port
  if (port === LIVE_DATABASE_PORT) fail(`refusing live PostgreSQL port ${LIVE_DATABASE_PORT}`)
  if (port !== TEST_DATABASE_PORT)
    fail(`database target must use isolated port ${TEST_DATABASE_PORT}`)
  const database = databaseNameFromUrl(parsed)
  if (!/^sara_test_(?:baseline|rehearsal|run)_[a-z0-9][a-z0-9_]{0,62}$/.test(database)) {
    fail(`refusing unsafe database name: ${database}`)
  }
  return {
    host: hostname,
    port,
    database,
  }
}

export function buildRehearsalPlan({ manifest: rawManifest, databaseUrl, observedIdentity }) {
  const manifest = validateManifest(rawManifest)
  const target = validateDatabaseTarget({ databaseUrl, observedIdentity })
  const steps = manifest.components
    .map((component) => ({
      order: component.order,
      component_id: component.id,
      kind: component.kind,
      component_sha256: component.sha256,
      files: component.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
    }))
    .sort(
      (left, right) =>
        left.order - right.order || left.component_id.localeCompare(right.component_id)
    )
  const planWithoutDigest = {
    schema: REHEARSAL_PLAN_SCHEMA,
    executable: false,
    status: 'blocked-pending-coordinator-contract-freeze',
    manifest_sha256: manifest.sha256,
    target,
    steps,
  }
  return {
    ...planWithoutDigest,
    sha256: sha256(canonicalJson(planWithoutDigest)),
  }
}
