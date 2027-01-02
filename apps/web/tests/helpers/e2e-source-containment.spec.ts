import { expect, test } from '@playwright/test'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

const TESTS_ROOT = path.resolve(__dirname, '..')
const WEB_ROOT = path.resolve(TESTS_ROOT, '..')
const STANDALONE_AUTH_SOURCES = [
  'scripts/start-ui-audit.mjs',
  'test-auth-automated.mjs',
  'test-direct-auth.mjs',
  'test-jwt-verification.mjs',
] as const
const REQUIRED_ENV_BY_SOURCE = new Map<string, readonly string[]>([
  ['scripts/start-ui-audit.mjs', ['SARA_E2E_EMAIL', 'SARA_E2E_PASSWORD']],
  [
    'test-auth-automated.mjs',
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SARA_E2E_EMAIL', 'SARA_E2E_PASSWORD'],
  ],
  [
    'test-direct-auth.mjs',
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SARA_E2E_EMAIL', 'SARA_E2E_PASSWORD'],
  ],
  [
    'test-jwt-verification.mjs',
    ['SARA_TEST_JWT_SECRET', 'SARA_TEST_USER_ID', 'SARA_TEST_TENANT_ID', 'SARA_E2E_EMAIL'],
  ],
])
const ALLOWED_LITERAL_EMAIL_DOMAINS = new Set(['example.com'])
const ALLOWED_SYNTHETIC_PASSWORD_FILES = new Set([
  'chat-e2e.spec.ts',
  'frontend.spec.ts',
  'full-flow.spec.ts',
  'test-auth.spec.ts',
])

async function collectTypeScriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) return collectTypeScriptFiles(entryPath)
      return /\.(?:ts|tsx)$/.test(entry.name) ? [entryPath] : []
    })
  )
  return files.flat()
}

test('Web E2E sources contain no production hosts, unsafe fallbacks, or live credentials', async () => {
  const files = [
    ...(await collectTypeScriptFiles(TESTS_ROOT)),
    ...(await collectTypeScriptFiles(path.join(WEB_ROOT, 'e2e'))),
    path.join(WEB_ROOT, 'playwright.config.ts'),
    path.join(WEB_ROOT, 'playwright.atomic-context.config.ts'),
    // `playwright.chat-agent-box.config.ts` was removed with the legacy chat surface (6C).
    path.join(WEB_ROOT, 'playwright.chat-streaming.config.ts'),
    path.join(WEB_ROOT, 'playwright.chat-visual.config.ts'),
    path.join(WEB_ROOT, 'playwright.tasks-visual.config.ts'),
    path.join(WEB_ROOT, 'playwright.visual.config.ts'),
    path.join(WEB_ROOT, 'scripts/test-runtime-config.mjs'),
    ...STANDALONE_AUTH_SOURCES.map((sourcePath) => path.join(WEB_ROOT, sourcePath)),
  ]
  const findings: string[] = []
  const productionDomainPattern = new RegExp(['hosted-sara', 'example'].join('\\.'))
  const legacyEnvironmentNames = [
    ['process', 'env', 'BASE_URL'].join('\\.'),
    ['process', 'env', 'E2E_EMAIL'].join('\\.'),
    ['process', 'env', 'E2E_PASSWORD'].join('\\.'),
    ['SARA', 'CANARY', 'EMAIL'].join('_'),
    ['SARA', 'CANARY', 'PASSWORD'].join('_'),
  ].map((source) => new RegExp(source))

  for (const file of files) {
    const source = await readFile(file, 'utf8')
    const relativePath = path.relative(WEB_ROOT, file)
    const isStandaloneAuthSource = STANDALONE_AUTH_SOURCES.some(
      (sourcePath) => sourcePath === relativePath
    )
    const isMainConfig = relativePath === 'playwright.config.ts'
    const isMainEnvironmentHelper = relativePath === 'tests/helpers/e2e-env.ts'

    if (productionDomainPattern.test(source)) {
      findings.push(`${relativePath}: production domain literal`)
    }

    for (const match of source.matchAll(/https?:\/\/((?:\d{1,3}\.){3}\d{1,3})/g)) {
      if (match[1] !== '127.0.0.1' && match[1] !== '0.0.0.0') {
        findings.push(`${relativePath}: non-local IP literal`)
      }
    }

    if (
      (isMainConfig || isMainEnvironmentHelper) &&
      /127\.0\.0\.1:(?:3000|3001)|localhost:(?:3000|3001)/.test(source)
    ) {
      findings.push(`${relativePath}: reserved production-port fallback`)
    }

    if (isMainConfig && (/\bwebServer\s*:/.test(source) || /\bpnpm\s+dev\b/.test(source))) {
      findings.push(`${relativePath}: main Playwright config may start an implicit server`)
    }

    for (const pattern of legacyEnvironmentNames) {
      if (pattern.test(source)) findings.push(`${relativePath}: legacy E2E environment name`)
    }

    for (const environmentName of REQUIRED_ENV_BY_SOURCE.get(relativePath) ?? []) {
      if (!source.includes(`requireTestEnv('${environmentName}')`)) {
        findings.push(
          `${relativePath}: ${environmentName} does not fail closed through requireTestEnv`
        )
      }
    }

    for (const match of source.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
      const domain = match[1].toLowerCase()
      if (!ALLOWED_LITERAL_EMAIL_DOMAINS.has(domain) && !domain.endsWith('.local')) {
        findings.push(`${relativePath}: non-synthetic email literal`)
      }
    }

    if (
      /const\s+(?:(?:LOGIN_)?PASSWORD|JWT_SECRET)\s*=\s*['"][^'"]+['"]/.test(source) &&
      !ALLOWED_SYNTHETIC_PASSWORD_FILES.has(path.basename(file))
    ) {
      findings.push(`${relativePath}: credential literal outside disposable-user coverage`)
    }

    if (
      /process\.env\.[A-Z0-9_]*(?:EMAIL|PASSWORD|JWT_SECRET)[A-Z0-9_]*\s*(?:\|\||\?\?)\s*['"][^'"]+['"]/.test(
        source
      )
    ) {
      findings.push(`${relativePath}: credential environment fallback literal`)
    }

    if (/sb_(?:publishable|secret)_[A-Za-z0-9._-]{16,}/.test(source)) {
      findings.push(`${relativePath}: Supabase key literal`)
    }

    if (
      isStandaloneAuthSource &&
      (/console\.(?:log|error)\([^\n]*(?:testToken|access_token|token\.substring)/.test(source) ||
        /Auth header:[^\n]*Bearer/.test(source))
    ) {
      findings.push(`${relativePath}: authentication token written to console`)
    }

    if (
      /\.fill\([^,\n]*password[^,\n]*,\s*['"][^'"]+['"]\s*\)/i.test(source) ||
      /password[^\n]*?\.fill\(\s*['"][^'"]+['"]\s*\)/i.test(source)
    ) {
      findings.push(`${relativePath}: password literal submitted by a test`)
    }
  }

  expect(findings).toEqual([])
})
