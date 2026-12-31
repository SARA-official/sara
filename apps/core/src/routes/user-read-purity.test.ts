import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const userRoutes = readFileSync(join(__dirname, 'user.ts'), 'utf8')

function routeSection(start: string, end: string): string {
  const startIndex = userRoutes.indexOf(start)
  const endIndex = userRoutes.indexOf(end, startIndex + start.length)
  expect(startIndex).toBeGreaterThanOrEqual(0)
  expect(endIndex).toBeGreaterThan(startIndex)
  return userRoutes.slice(startIndex, endIndex)
}

describe('user settings read purity', () => {
  it.each([
    ['profile', "fastify.get('/profile'", "fastify.patch('/profile'"],
    ['preferences', "fastify.get('/preferences'", "fastify.patch('/preferences'"],
  ])('keeps the %s GET route free of persistence mutations', (_name, start, end) => {
    const section = routeSection(start, end)
    expect(section).toContain('.maybeSingle()')
    expect(section).not.toMatch(/\.(?:insert|update|upsert|delete)\s*\(/u)
  })

  it('persists synthesized defaults only when the user patches a resource', () => {
    expect(routeSection("fastify.patch('/profile'", "fastify.get('/preferences'")).toContain(
      '.upsert('
    )
    // The `/preferences` PATCH must still create the row when none exists — that is the property
    // this assertion protects. Until 2026-08-17 it pinned `.upsert(`; the handler now does
    // `.update()` → `.insert()` on no-row → `.update()` retry on a 23505 unique violation, which
    // handles the concurrent-create race a plain upsert does not. The mechanism changed and got
    // stronger; the property did not. Pinning `.insert(` keeps "it can create the row" checked
    // without re-pinning one specific SQL verb.
    const preferencesPatch = routeSection(
      "fastify.patch('/preferences'",
      "fastify.get('/ai-runtime'"
    )
    expect(preferencesPatch).toMatch(/\.(?:insert|upsert)\s*\(/u)
    expect(preferencesPatch).toContain('defaultUserPreferences(')
  })

  it('projects secret-free canonical chat readiness from the authenticated tenant', () => {
    const section = routeSection("fastify.get('/ai-runtime'", "fastify.patch(\n    '/ai-runtime'")

    expect(section).toContain('aiModelRuntimeResolver.getReadiness({')
    expect(section).toContain("runtimeKey: 'canonical_agent.chat'")
    expect(section).toContain('tenantId,')
    expect(section).toContain('userId: user.id')
    expect(section).toContain('runtime_readiness: runtimeReadiness')
    expect(section).not.toMatch(/key_encrypted|key_iv|key_salt|key_tag|apiKey/u)
  })

  it('syncs the legacy default profile only when default_model is explicitly patched', () => {
    const section = routeSection(
      "fastify.patch(\n    '/ai-runtime'",
      "fastify.get('/avatar-candidates'"
    )

    expect(section).toContain('body.default_model === undefined')
    expect(section).toMatch(
      /body\.default_model === undefined[\s\S]*?syncDefaultRuntimeProfileFromSettings/u
    )
  })
})
