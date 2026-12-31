import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REPOSITORY_ROOT = resolve(WEB_ROOT, '../..')
const ESLINT_CONFIG = resolve(REPOSITORY_ROOT, 'eslint.config.js')
const SCRIPT = {
  boundaries: resolve(WEB_ROOT, 'scripts/check-design-system-boundaries.mjs'),
  copy: resolve(WEB_ROOT, 'scripts/check-hardcoded-copy.mjs'),
  i18n: resolve(WEB_ROOT, 'scripts/check-i18n-parity.mjs'),
  tokens: resolve(WEB_ROOT, 'scripts/check-token-usage.mjs'),
}

function fixture(files = {}, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sara-checks-'))
  const registryPath = resolve(root, 'apps/web/scripts/migrated-directories.json')
  if (!options.missingRegistry) {
    mkdirSync(dirname(registryPath), { recursive: true })
    const registry =
      options.rawRegistry ??
      JSON.stringify({
        migratedDirectories: options.directories ?? [
          'apps/web/src/design-system',
          'apps/web/src/i18n',
        ],
      })
    writeFileSync(registryPath, registry)
  }
  for (const [relativePath, contents] of Object.entries(files)) {
    const path = resolve(root, relativePath)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  return root
}

function run(checker, root) {
  const result = spawnSync(process.execPath, [SCRIPT[checker]], {
    cwd: WEB_ROOT,
    encoding: 'utf8',
    env: { ...process.env, SARA_CHECK_ROOT: root },
    maxBuffer: 1024 * 1024,
  })
  return {
    output: `${result.stdout}${result.stderr}`,
    status: result.status,
  }
}

function verify(checker, files, expected, options) {
  const root = fixture(files, options)
  try {
    const result = run(checker, root)
    assert.equal(result.status, expected.status, result.output)
    if (expected.pattern) assert.match(result.output, expected.pattern)
    return result
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('scope loader fails closed when the registry is missing', () => {
  verify(
    'copy',
    {},
    { status: 1, pattern: /migrated-directories\.json not found at/u },
    {
      missingRegistry: true,
    }
  )
})

test('scope loader rejects malformed JSON and a wrong registry shape', () => {
  verify('copy', {}, { status: 1, pattern: /failed to parse/u }, { rawRegistry: '{' })
  verify(
    'copy',
    {},
    { status: 1, pattern: /migratedDirectories must be an array of strings/u },
    { rawRegistry: '{"migratedDirectories":[1]}' }
  )
})

test('scope loader accepts an empty scope and skips missing directories', () => {
  verify(
    'copy',
    {},
    { status: 0, pattern: /no migrated directories in scope/u },
    { directories: [] }
  )
  verify('copy', {}, { status: 0, pattern: /skipping missing migrated directory/u })
})

test('scope resolution rejects relative and absolute repository escapes for every consumer', () => {
  for (const checker of ['copy', 'i18n']) {
    verify(
      checker,
      {},
      { status: 1, pattern: /migrated directory escapes repository root/u },
      { directories: ['../outside'] }
    )
    verify(
      checker,
      {},
      { status: 1, pattern: /migrated directory escapes repository root/u },
      { directories: ['/tmp/outside-sara-check-scope'] }
    )
  }
})

const cleanCatalogues = {
  'apps/web/messages/en/common.json': JSON.stringify({
    greeting: 'Hello {name}',
    items: '{count, plural, one {# item} other {# items}}',
    ordinal: '{position, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}',
    owner: '{gender, select, female {Her item} male {His item} other {Their item}}',
    amount: '{amount, number, ::currency/USD compact-short}',
    date: '{date, date, ::yyyyMMdd}',
  }),
  'apps/web/messages/de/common.json': JSON.stringify({
    greeting: 'Hallo {name}',
    items: '{count, plural, one {# Element} other {# Elemente}}',
    ordinal: '{position, selectordinal, one {#.} two {#.} few {#.} other {#.}}',
    owner: '{gender, select, female {Ihr Element} male {Sein Element} other {Deren Element}}',
    amount: '{amount, number, ::currency/EUR compact-short}',
    date: '{date, date, ::yyyyMMdd}',
  }),
}

test('check:i18n accepts clean key parity and FormatJS ICU syntax', () => {
  verify('i18n', cleanCatalogues, { status: 0, pattern: /i18n parity clean/u })
})

test('check:i18n accepts the pre-catalogue state', () => {
  verify('i18n', {}, { status: 0, pattern: /no message catalogues yet/u })
})

test('check:i18n skips catalogues for empty and unrelated migrated scopes', () => {
  const mismatchedCatalogues = {
    'apps/web/messages/en/common.json': '{"missing":"value"}',
    'apps/web/messages/de/common.json': '{}',
  }
  verify(
    'i18n',
    mismatchedCatalogues,
    { status: 0, pattern: /no i18n scope active; nothing to check/u },
    { directories: [] }
  )
  verify(
    'i18n',
    mismatchedCatalogues,
    { status: 0, pattern: /no i18n scope active; nothing to check/u },
    { directories: ['apps/web/src/features/example'] }
  )
})

for (const directory of ['apps/web/src/i18n', 'apps/web/src', 'apps/web/src/i18n/runtime']) {
  test(`check:i18n activates for registry path ${directory}`, () => {
    verify(
      'i18n',
      {
        'apps/web/messages/en/common.json': '{"missing":"value"}',
        'apps/web/messages/de/common.json': '{}',
      },
      { status: 1, pattern: /MISSING_DE common\.missing/u },
      { directories: [directory] }
    )
  })
}

const i18nSeeds = [
  {
    name: 'MISSING_DE',
    files: {
      'apps/web/messages/en/common.json': '{"present":"yes","missing":"yes"}',
      'apps/web/messages/de/common.json': '{"present":"ja"}',
    },
  },
  {
    name: 'EXTRA_DE',
    files: {
      'apps/web/messages/en/common.json': '{"present":"yes"}',
      'apps/web/messages/de/common.json': '{"present":"ja","extra":"ja"}',
    },
  },
  {
    name: 'MISSING_NAMESPACE',
    files: { 'apps/web/messages/en/common.json': '{}' },
  },
  {
    name: 'DUPLICATE_KEY',
    files: {
      'apps/web/messages/en/common.json': '{"save":"Save","save":"Again"}',
      'apps/web/messages/de/common.json': '{"save":"Speichern"}',
    },
  },
  {
    name: 'UNSUPPORTED_LOCALE',
    files: {
      ...cleanCatalogues,
      'apps/web/messages/fr/common.json': '{}',
    },
  },
]

for (const seed of i18nSeeds) {
  test(`check:i18n detects ${seed.name}`, () => {
    verify('i18n', seed.files, { status: 1, pattern: new RegExp(seed.name, 'u') })
  })
}

const invalidIcuMessages = [
  ['unbalanced argument', 'Hello {name'],
  ['unsupported argument type', '{value, unsupported}'],
  ['missing plural other option', '{count, plural, one {# item}}'],
  ['invalid plural exact-value selector', '{count, plural, =invalid {none} other {# items}}'],
  [
    'duplicate plural category option',
    '{count, plural, one {one item} one {another item} other {# items}}',
  ],
  ['missing select other option', '{gender, select, female {Her item}}'],
  [
    'duplicate select option',
    '{gender, select, female {Her item} female {Another item} other {Their item}}',
  ],
  ['missing select option body', '{gender, select, female other {Their item}}'],
  ['missing selectordinal other option', '{position, selectordinal, one {#st}}'],
  ['empty number skeleton', '{amount, number, ::}'],
  ['unsupported date skeleton field', '{date, date, ::yyyyMMddZ}'],
]

for (const [name, message] of invalidIcuMessages) {
  test(`check:i18n detects INVALID_ICU for ${name}`, () => {
    verify(
      'i18n',
      {
        'apps/web/messages/en/common.json': JSON.stringify({ value: message }),
        'apps/web/messages/de/common.json': JSON.stringify({ value: 'Gültig' }),
      },
      { status: 1, pattern: /INVALID_ICU/u }
    )
  })
}

test('check:i18n reports malformed catalogue JSON', () => {
  verify(
    'i18n',
    {
      'apps/web/messages/en/common.json': '{',
      'apps/web/messages/de/common.json': '{}',
    },
    { status: 1, pattern: /INVALID_JSON apps\/web\/messages\/en\/common\.json/u }
  )
})

test('check:copy accepts translated JSX and structural attributes', () => {
  verify(
    'copy',
    {
      'apps/web/src/design-system/Clean.tsx': `
        export function Clean() {
          const t = (key: string) => key
          return <button className="button.primary" data-testid="save" aria-label={t('save.label')}>{t('save.label')}</button>
        }
      `,
    },
    { status: 0, pattern: /hardcoded copy check clean/u }
  )
})

test('check:copy suppresses literals only inside named translation calls', () => {
  verify(
    'copy',
    {
      'apps/web/src/design-system/Translated.tsx': `
        export const Translated = () => (
          <>
            <div>{t('Hardcoded-looking translation key')}</div>
            <div title={useTranslations('Hardcoded-looking namespace')} />
            <div aria-label={getTranslations('Hardcoded-looking server key')} />
          </>
        )
      `,
    },
    { status: 0, pattern: /hardcoded copy check clean/u }
  )
})

test('check:copy traverses non-translation helper arguments in JSX expressions and attributes', () => {
  verify(
    'copy',
    {
      'apps/web/src/design-system/Helpers.tsx': `
        export const Helpers = () => (
          <>
            <div>{formatMessage('Hardcoded helper copy')}</div>
            <button aria-label={formatLabel('Hardcoded button label')} />
          </>
        )
      `,
    },
    { status: 1, pattern: /HARDCODED_COPY/u }
  )
})

test('check:copy leaves nested JSX to the normal JSX visitor', () => {
  const result = verify(
    'copy',
    {
      'apps/web/src/design-system/Nested.tsx': `
        export const Nested = ({ show }) => (
          <div>{show && <span className="two words">Visible text</span>}</div>
        )
      `,
    },
    { status: 1, pattern: /HARDCODED_COPY "Visible text"/u }
  )
  assert.doesNotMatch(result.output, /two words/u)
  assert.equal([...result.output.matchAll(/HARDCODED_COPY/gu)].length, 1, result.output)
})

test('check:copy suppresses every literal under translation-call ancestry only', () => {
  const result = verify(
    'copy',
    {
      'apps/web/src/design-system/TranslationAncestry.tsx': `
        export const TranslationAncestry = () => (
          <div>
            {t(format('Nested translation input'))}
            {useTranslations(format('Nested namespace input'))}
            {getTranslations(format('Nested server input'))}
            {format('Non-translation sibling')}
          </div>
        )
      `,
    },
    { status: 1, pattern: /HARDCODED_COPY "Non-translation sibling"/u }
  )
  assert.doesNotMatch(result.output, /Nested translation input/u)
  assert.doesNotMatch(result.output, /Nested namespace input/u)
  assert.doesNotMatch(result.output, /Nested server input/u)
  assert.equal([...result.output.matchAll(/HARDCODED_COPY/gu)].length, 1, result.output)
})

const copySeeds = [
  ['JSX text', '<div>Hello world</div>'],
  ['aria-label', '<button aria-label="Save item" />'],
  ['title', '<div title="More information" />'],
  ['placeholder', '<input placeholder="Enter value" />'],
  ['alt', '<img alt="User portrait" />'],
  ['label', '<Field label="Account name" />'],
  ['template segment', '<div>{`Hello ${name}`}</div>'],
]

for (const [name, jsx] of copySeeds) {
  test(`check:copy detects HARDCODED_COPY in ${name}`, () => {
    verify(
      'copy',
      {
        'apps/web/src/design-system/Violation.tsx': `export const Violation = ({ name }) => ${jsx}`,
      },
      { status: 1, pattern: /HARDCODED_COPY/u }
    )
  })
}

test('check:copy skips test files', () => {
  verify(
    'copy',
    {
      'apps/web/src/design-system/Copy.test.tsx':
        'export const Copy = () => <div>Hello world</div>',
    },
    { status: 0, pattern: /hardcoded copy check clean/u }
  )
})

test('check:copy accepts reasoned line and block exemptions', () => {
  verify(
    'copy',
    {
      'apps/web/src/design-system/Exempt.tsx': `
        export const Line = () => <div>Legal product name</div> // i18n-exempt: registered trademark
        /* i18n-exempt-start: externally supplied legal copy */
        export const Block = () => <div>Terms and conditions</div>
        /* i18n-exempt-end */
      `,
    },
    { status: 0, pattern: /hardcoded copy check clean/u }
  )
})

test('check:copy rejects reasonless line and block exemptions', () => {
  verify(
    'copy',
    {
      'apps/web/src/design-system/Exempt.tsx': `
        export const Line = () => <div>Legal product name</div> // i18n-exempt
        /* i18n-exempt-start */
        export const Block = () => <div>Terms and conditions</div>
        /* i18n-exempt-end */
      `,
    },
    { status: 1, pattern: /EXEMPTION_WITHOUT_REASON/u }
  )
})

test('check:copy ignores directive-shaped string contents', () => {
  verify(
    'copy',
    {
      'apps/web/src/design-system/FakeDirective.tsx': `
        const marker = '/* i18n-exempt-start: not a comment */'
        export const FakeDirective = () => <div>Hardcoded copy remains visible</div>
        const end = '/* i18n-exempt-end */'
      `,
    },
    { status: 1, pattern: /HARDCODED_COPY/u }
  )
})

test('check:copy fails closed for unclosed, orphan, and malformed block directives', () => {
  verify(
    'copy',
    {
      'apps/web/src/design-system/Unclosed.tsx': `
        /* i18n-exempt-start: legal copy */
        export const Unclosed = () => <div>Legal copy</div>
      `,
    },
    { status: 1, pattern: /MALFORMED_EXEMPTION/u }
  )
  verify(
    'copy',
    { 'apps/web/src/design-system/Orphan.tsx': '/* i18n-exempt-end */\nexport const Value = 1' },
    { status: 1, pattern: /MALFORMED_EXEMPTION/u }
  )
  verify(
    'copy',
    {
      'apps/web/src/design-system/Malformed.tsx':
        '// i18n-exempt because it is legal\nexport const Value = 1',
    },
    { status: 1, pattern: /MALFORMED_EXEMPTION/u }
  )
})

test('check:boundaries accepts clean imports and its two owned-library exceptions', () => {
  verify(
    'boundaries',
    {
      'apps/web/src/design-system/Clean.ts': "export { token } from './token'",
      'apps/web/src/design-system/icons/Icon.tsx':
        "import { Camera } from 'lucide-react'; export const Icon = Camera",
      'apps/web/src/design-system/primitives/Dialog.tsx':
        "import * as Dialog from '@radix-ui/react-dialog'; export { Dialog }",
      'apps/web/src/features/example/Types.ts':
        "import type { DialogProps } from '@radix-ui/react-dialog'; export type Props = DialogProps",
      'apps/web/src/features/example/Exports.ts':
        "export type { DialogProps } from '@radix-ui/react-dialog'",
      'apps/web/src/design-system/icons/DynamicIcon.ts':
        "export const load = () => import('lucide-react')",
      'apps/web/src/design-system/primitives/DynamicDialog.ts':
        "export const load = () => import('@radix-ui/react-dialog')",
      'apps/web/src/design-system/schema.ts':
        "export const parse = (schema) => schema.from('ordinary-value')",
    },
    { status: 0, pattern: /boundary check clean/u },
    { directories: ['apps/web/src/design-system', 'apps/web/src/features'] }
  )
})

const boundarySeeds = [
  [
    'DIRECT_ICON_IMPORT',
    'apps/web/src/design-system/widgets/Icon.tsx',
    "import { Camera } from 'lucide-react'; export const Icon = Camera",
  ],
  [
    'DIRECT_RADIX_IMPORT',
    'apps/web/src/features/example/Dialog.tsx',
    "import * as Dialog from '@radix-ui/react-dialog'; export const Value = Dialog",
  ],
  [
    'DIRECT_FETCH_IN_COMPONENT',
    'apps/web/src/features/example/View.tsx',
    "export async function View() { await fetch('/api/example'); return <div /> }",
  ],
  [
    'LEGACY_IMPORT',
    'apps/web/src/features/example/View.tsx',
    "import { Button } from '@/components/ui/button'; export const View = Button",
  ],
  [
    'DIRECT_SUPABASE_QUERY',
    'apps/web/src/design-system/query.ts',
    "export const load = (supabase) => supabase.from('user_preferences').select('*')",
  ],
  [
    'RAW_MESSAGE_IMPORT',
    'apps/web/src/design-system/messages.ts',
    "import messages from '@/messages/en/common.json'; export { messages }",
  ],
  [
    'DYNAMIC_IMPORT_PATH',
    'apps/web/src/design-system/dynamic.ts',
    'export const load = (path) => import(path)',
  ],
]

for (const [rule, path, source] of boundarySeeds) {
  test(`check:boundaries detects ${rule}`, () => {
    verify(
      'boundaries',
      { [path]: source },
      { status: 1, pattern: new RegExp(rule, 'u') },
      path.includes('/features/') ? { directories: ['apps/web/src/features'] } : undefined
    )
  })
}

const literalDynamicBoundarySeeds = [
  [
    'DIRECT_ICON_IMPORT',
    'apps/web/src/design-system/widgets/dynamic-icon.ts',
    "export const load = () => import('lucide-react')",
  ],
  [
    'DIRECT_RADIX_IMPORT',
    'apps/web/src/design-system/widgets/dynamic-dialog.ts',
    "export const load = () => import('@radix-ui/react-dialog')",
  ],
  [
    'LEGACY_IMPORT',
    'apps/web/src/features/example/dynamic-legacy.ts',
    "export const load = () => import('@/components/ui/button')",
  ],
  [
    'RAW_MESSAGE_IMPORT',
    'apps/web/src/design-system/dynamic-message.ts',
    "export const load = () => import('@/messages/en/common.json')",
  ],
]

for (const [rule, path, source] of literalDynamicBoundarySeeds) {
  test(`check:boundaries applies ${rule} to literal dynamic imports`, () => {
    verify(
      'boundaries',
      { [path]: source },
      { status: 1, pattern: new RegExp(rule, 'u') },
      path.includes('/features/') ? { directories: ['apps/web/src/features'] } : undefined
    )
  })
}

test('check:boundaries limits .from() detection to static Supabase client receivers', () => {
  verify(
    'boundaries',
    {
      'apps/web/src/design-system/Schema.ts':
        "export const parse = (schema) => schema.from('ordinary-value')",
    },
    { status: 0, pattern: /boundary check clean/u }
  )
  verify(
    'boundaries',
    {
      'apps/web/src/design-system/Supabase.ts':
        "export const load = (supabaseClient) => supabaseClient.from('protected_table')",
    },
    { status: 1, pattern: /DIRECT_SUPABASE_QUERY protected_table/u }
  )
})

test('check:boundaries derives Supabase clients from proven factory imports and aliases', () => {
  const result = verify(
    'boundaries',
    {
      'apps/web/src/design-system/ImportedFactories.ts': `
        import { createClient as makeExternal } from '@supabase/supabase-js'
        import { createBrowserClient as makeLocal } from '@/lib/supabase/client'
        import { createServerClient as makeRelative } from '../lib/supabase/server'
        const external = makeExternal('url', 'key')
        const local = makeLocal()
        const relative = makeRelative()
        external.from('external_table')
        local.from('local_table')
        relative.from('relative_table')
      `,
    },
    { status: 1, pattern: /DIRECT_SUPABASE_QUERY external_table/u }
  )
  assert.match(result.output, /DIRECT_SUPABASE_QUERY local_table/u)
  assert.match(result.output, /DIRECT_SUPABASE_QUERY relative_table/u)
})

test('check:boundaries propagates proven Supabase receivers and imported type aliases', () => {
  const result = verify(
    'boundaries',
    {
      'apps/web/src/design-system/Provenance.ts': `
        import { createClient as makeDatabase } from '@supabase/supabase-js'
        import type { SupabaseClient as DatabaseClient } from '@supabase/supabase-js'
        import { browserClient as importedDatabase } from '@/lib/supabase/client'
        const root = makeDatabase('url', 'key')
        const derived = root
        derived.from('derived_table')
        importedDatabase.from('imported_receiver_table')
        export const typed = (database: DatabaseClient) => database.from('typed_table')
      `,
    },
    { status: 1, pattern: /DIRECT_SUPABASE_QUERY derived_table/u }
  )
  assert.match(result.output, /DIRECT_SUPABASE_QUERY imported_receiver_table/u)
  assert.match(result.output, /DIRECT_SUPABASE_QUERY typed_table/u)
})

test('check:boundaries does not infer Supabase provenance from generic createClient spelling', () => {
  verify(
    'boundaries',
    {
      'apps/web/src/design-system/GenericClient.ts': `
        import { createClient } from 'unrelated-sdk'
        const database = createClient()
        database.from('ordinary_collection')
        export const parse = (schema) => schema.from('ordinary_value')
      `,
    },
    { status: 0, pattern: /boundary check clean/u }
  )
})

test('check:boundaries permits all-type Radix export specifiers but rejects mixed exports', () => {
  verify(
    'boundaries',
    {
      'apps/web/src/features/example/TypeExports.ts':
        "export { type DialogProps, type DialogContentProps } from '@radix-ui/react-dialog'",
    },
    { status: 0, pattern: /boundary check clean/u },
    { directories: ['apps/web/src/features'] }
  )
  verify(
    'boundaries',
    {
      'apps/web/src/features/example/MixedExports.ts':
        "export { type DialogProps, Root } from '@radix-ui/react-dialog'",
    },
    { status: 1, pattern: /DIRECT_RADIX_IMPORT/u },
    { directories: ['apps/web/src/features'] }
  )
})

test('check:tokens accepts token-owned values, comments, tests, and reasoned exemptions', () => {
  verify(
    'tokens',
    {
      'apps/web/src/design-system/tokens/colors.css':
        ':root { --raw: #fff; } /* PLACEHOLDER — D-01 */',
      'apps/web/src/design-system/Clean.css':
        '/* #fff */\n.clean { color: var(--sara-color-text-primary); }',
      'apps/web/src/design-system/Color.test.tsx': "expect(color).toBe('#fff')",
      'apps/web/src/design-system/Exempt.tsx':
        'export const Exempt = () => <div className="bg-red-500" /> /* token-exempt: third-party contract */',
    },
    { status: 0, pattern: /placeholder-debt: 1/u }
  )
})

const tokenSeeds = [
  ['RAW_HEX', '<svg fill="#fff" />'],
  ['RAW_COLOR_FUNCTION', "<div style={{ color: 'rgb(1, 2, 3)' }} />"],
  ['ARBITRARY_TW_COLOR', '<div className="bg-[#fff]" />'],
  ['TW_PALETTE_COLOR', '<div className="text-red-500" />'],
  ['FEATURE_DARK_CLASS', '<div className="dark:bg-surface" />'],
  ['ARBITRARY_Z_INDEX', '<div className="z-[99]" />'],
]

for (const [rule, jsx] of tokenSeeds) {
  test(`check:tokens detects ${rule}`, () => {
    verify(
      'tokens',
      { 'apps/web/src/design-system/Violation.tsx': `export const Violation = () => ${jsx}` },
      { status: 1, pattern: new RegExp(rule, 'u') }
    )
  })
}

test('check:tokens detects raw CSS colours', () => {
  verify(
    'tokens',
    { 'apps/web/src/design-system/violation.css': '.bad { color: hsl(10, 20%, 30%); }' },
    { status: 1, pattern: /RAW_COLOR_FUNCTION/u }
  )
})

test('check:tokens rejects a reasonless exemption', () => {
  verify(
    'tokens',
    {
      'apps/web/src/design-system/Exempt.tsx':
        'export const Exempt = () => <div className="bg-red-500" /> /* token-exempt */',
    },
    { status: 1, pattern: /EXEMPTION_WITHOUT_REASON/u }
  )
})

test('check:tokens ignores directive-shaped string contents', () => {
  verify(
    'tokens',
    {
      'apps/web/src/design-system/FakeDirective.tsx':
        'export const FakeDirective = () => <div title={\'/* token-exempt: not a comment */\'} className="bg-red-500" />',
    },
    { status: 1, pattern: /TW_PALETTE_COLOR/u }
  )
})

test('check:tokens fails closed for malformed block-like directives', () => {
  verify(
    'tokens',
    {
      'apps/web/src/design-system/Start.tsx':
        '/* token-exempt-start: unsupported block */\nexport const Value = 1',
    },
    { status: 1, pattern: /MALFORMED_EXEMPTION/u }
  )
  verify(
    'tokens',
    {
      'apps/web/src/design-system/End.tsx': '/* token-exempt-end */\nexport const Value = 1',
    },
    { status: 1, pattern: /MALFORMED_EXEMPTION/u }
  )
  verify(
    'tokens',
    {
      'apps/web/src/design-system/Malformed.tsx':
        '/* token-exempt because vendor */\nexport const Value = 1',
    },
    { status: 1, pattern: /MALFORMED_EXEMPTION/u }
  )
})

test('ESLint enforces redesigned imports while preserving owned and legacy exceptions', () => {
  const cases = [
    {
      filename: 'apps/web/src/design-system/lint-seed.tsx',
      source: "import { Camera } from 'lucide-react'\nexport const icon = Camera\n",
      status: 1,
      pattern: /no-restricted-imports/u,
    },
    {
      filename: 'apps/web/src/design-system/icons/lint-clean.tsx',
      source: "import { Camera } from 'lucide-react'\nexport const icon = Camera\n",
      status: 0,
    },
    {
      filename: 'apps/web/src/design-system/primitives/lint-clean.tsx',
      source: "import * as Dialog from '@radix-ui/react-dialog'\nexport { Dialog }\n",
      status: 0,
    },
    {
      filename: 'apps/web/src/features/lint-types.ts',
      source:
        "import type { DialogProps } from '@radix-ui/react-dialog'\nexport type { AlertDialogProps } from '@radix-ui/react-alert-dialog'\nexport { type DialogContentProps } from '@radix-ui/react-dialog'\nexport type Props = DialogProps\n",
      status: 0,
    },
    {
      filename: 'apps/web/src/components/lint-legacy.tsx',
      source: "import { Camera } from 'lucide-react'\nexport const icon = Camera\n",
      status: 0,
    },
  ]

  for (const expected of cases) {
    const result = spawnSync(
      'pnpm',
      ['exec', 'eslint', '--stdin', '--stdin-filename', expected.filename],
      { cwd: REPOSITORY_ROOT, encoding: 'utf8', input: expected.source }
    )
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, expected.status, output)
    if (expected.pattern) assert.match(output, expected.pattern)
  }
})

test('eslint config preserves the pre-existing semicolon style', () => {
  const config = readFileSync(ESLINT_CONFIG, 'utf8')
  assert.match(config, /^const js = require\('@eslint\/js'\);$/mu)
  assert.match(config, /const globals = require\('globals'\);/u)
  assert.match(config, /\n\];\s*$/u)
})
