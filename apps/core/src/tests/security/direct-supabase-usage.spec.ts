import { readdir, readFile } from 'fs/promises'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../repositoryPath'

const repoRoot = repositoryPath()
const webSrc = path.join(repoRoot, 'apps/web/src')

async function listSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '.next' || entry.name === 'node_modules') return []
        return listSourceFiles(fullPath)
      }
      if (!/\.(ts|tsx)$/.test(entry.name)) return []
      return [fullPath]
    })
  )
  return files.flat()
}

function relative(filePath: string): string {
  return path.relative(repoRoot, filePath)
}

async function inspectSourceFile(file: string): Promise<string[]> {
  const source = await readFile(file, 'utf8')
  const rel = relative(file)
  const violations: string[] = []
  const isSupabaseClientModule =
    rel === 'apps/web/src/lib/supabase/client.ts' ||
    rel === 'apps/web/src/lib/supabase/server.ts' ||
    rel === 'apps/web/src/lib/supabase/types.ts'
  const isServerProxyRoute = rel.startsWith('apps/web/src/app/api/')
  const isServerStorageProxy = rel === 'apps/web/src/app/storage/[...path]/route.ts'
  const allowedDirectStorageUpload = rel === 'apps/web/src/components/dam/DamPage.tsx'

  if (source.includes('/rest/v1')) {
    violations.push(`${rel}: direct PostgREST URL literal`)
  }

  if (source.includes('/storage/v1/object/public/')) {
    violations.push(`${rel}: public storage object URL literal`)
  }

  if (
    !isSupabaseClientModule &&
    !isServerProxyRoute &&
    !isServerStorageProxy &&
    /\b(?:supabase|client)\.from\s*\(/.test(source)
  ) {
    violations.push(`${rel}: direct Supabase table access`)
  }

  const unsafeStoragePattern =
    /\bstorage\.from\s*\([^)]*\)\s*\.\s*(download|list|remove|getPublicUrl|createSignedUrl)\s*\(/g
  for (const match of source.matchAll(unsafeStoragePattern)) {
    violations.push(`${rel}: unsafe browser storage.${match[1]} call`)
  }

  if (!allowedDirectStorageUpload && /\bstorage\.from\s*\(/.test(source)) {
    violations.push(`${rel}: direct browser storage client usage`)
  }

  return violations
}

describe('direct Supabase browser usage guardrails', () => {
  it('keeps browser data access on Core API instead of direct PostgREST/table calls', async () => {
    const files = await listSourceFiles(webSrc)
    const violations = (await Promise.all(files.map(inspectSourceFile))).flat()

    expect(violations).toEqual([])
  }, 15_000)
})
