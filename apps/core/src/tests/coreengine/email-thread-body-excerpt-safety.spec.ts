import { expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8')
}

test('email.thread_body_excerpt never falls back to latest overall thread when subject_query exists', () => {
  const content = readSource('src/coreengine/executor/executePlan.ts')

  // Regression guard: this was the unsafe fallback that returned unrelated latest mail.
  expect(content).not.toMatch(
    /if\s*\(!thread\s*&&\s*action\.payload\.latest\s*&&\s*action\.payload\.subject_query\)/
  )

  // Ensure not-found path is explicit in result payload.
  expect(content).toMatch(/type:\s*'email\.thread_body_excerpt\.result'/)
  expect(content).toMatch(/not_found:\s*notFound/)
})
