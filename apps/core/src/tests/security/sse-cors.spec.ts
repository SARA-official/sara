import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../repositoryPath'

const sseRouteFiles = ['routes/chat/stream.ts', 'routes/tasks.ts']

describe('SSE CORS headers', () => {
  it('does not set credentialed wildcard CORS headers in streaming routes', async () => {
    for (const routeFile of sseRouteFiles) {
      const source = await readFile(repositoryPath('apps/core/src', routeFile), 'utf8')

      expect(source).toContain('text/event-stream')
      expect(source).not.toMatch(/Access-Control-Allow-Origin['"`,\s)]+['"`]\*/i)
      expect(source).not.toMatch(/Access-Control-Allow-Credentials/i)
    }
  })
})
