import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SOURCE_ROOT = path.resolve(__dirname, '..')

// DS-M05 deduplicated the Team roster route: app/ai-employees/page.tsx is now a
// redirect to /employees and calls no API at all, so it is no longer an active
// caller. REDIRECT_ONLY_ROUTES asserts that directly, so dropping it from the
// caller lists cannot hide a caller that quietly came back.
const REDIRECT_ONLY_ROUTES = ['app/ai-employees/page.tsx']

// SET-M18 removed the owner-inverted Settings entrypoint instead of retaining a
// second redirect page. Keep that removal under contract so the caller cannot
// quietly return outside the canonical /employees owner.
const REMOVED_ROUTES = ['app/settings/employees/page.tsx']

const ACTIVE_CALLERS = [
  'components/settings/PoliciesManagement.tsx',
  'components/settings/PolicyDetailPage.tsx',
  'components/employees/EmployeesList.tsx',
  'components/employees/EmployeeUpsertModal.tsx',
  'components/employees/tabs/PromptBuilderTab.tsx',
  'components/employees/tabs/RuntimeTab.tsx',
  'components/employees/tabs/PolicyTab.tsx',
  'components/employees/tabs/ToolsTab.tsx',
]

// Avatar upload is a legitimate exception to the shared authFetch client: it must
// send multipart/form-data without a JSON content-type header, so it uses a direct
// fetch with auth headers copied in and Content-Type stripped. DS-M05 ported this
// affordance onto EmployeeDetailHeader.tsx, which is now its only home after the
// route consolidation.
const AVATAR_UPLOAD_CALLERS = ['components/employees/EmployeeDetailHeader.tsx']

async function readCaller(relativePath: string): Promise<string> {
  return readFile(path.join(SOURCE_ROOT, relativePath), 'utf8')
}

describe('Policies and Employees authenticated API callers', () => {
  it('uses the shared authFetch client for every active caller', async () => {
    const findings: string[] = []

    for (const relativePath of ACTIVE_CALLERS) {
      const source = await readCaller(relativePath)
      if (
        !/import\s+\{[^}]*\bauthFetch\b[^}]*\}\s+from\s+['"]@\/lib\/auth-utils['"]/u.test(source)
      ) {
        findings.push(`${relativePath}: missing shared authFetch import`)
      }
      if (/\b(?:const|function)\s+authFetch\b/u.test(source)) {
        findings.push(`${relativePath}: defines a local authFetch wrapper`)
      }
    }

    expect(findings).toEqual([])
  })

  it('does not use plain fetch for Policies or Employees API calls', async () => {
    const findings: string[] = []

    for (const relativePath of ACTIVE_CALLERS) {
      const source = await readCaller(relativePath)
      for (const match of source.matchAll(/\bfetch\s*\(\s*(`[^`]*`|'[^']*'|"[^"]*")/gu)) {
        const requestUrl = match[1]
        if (!/\/api\/(?:policies|employees|agents)\b/u.test(requestUrl)) continue
        if (AVATAR_UPLOAD_CALLERS.includes(relativePath) && requestUrl.includes('/avatar')) {
          continue
        }
        findings.push(`${relativePath}: ${requestUrl}`)
      }
    }

    expect(findings).toEqual([])
  })

  it('keeps deduplicated routes as redirects that call no API', async () => {
    for (const relativePath of REDIRECT_ONLY_ROUTES) {
      const source = await readCaller(relativePath)

      expect(source).toMatch(/redirect\(['"]\/employees['"]\)/u)
      expect(source).not.toMatch(/\bfetch\s*\(/u)
      expect(source).not.toMatch(/\bauthFetch\b/u)
    }
  })

  it('keeps removed Settings routes absent', async () => {
    for (const relativePath of REMOVED_ROUTES) {
      await expect(readCaller(relativePath)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('keeps avatar multipart upload on direct fetch without a JSON content type', async () => {
    for (const relativePath of AVATAR_UPLOAD_CALLERS) {
      const source = await readCaller(relativePath)

      expect(source).toContain("headers.delete('content-type')")
      expect(source).toContain("headers.delete('Content-Type')")
      expect(source).toMatch(
        /fetch\(`\$\{getApiBaseUrl\(\)\}\/api\/employees\/\$\{[^}]+\}\/avatar`/u
      )
    }
  })
})
