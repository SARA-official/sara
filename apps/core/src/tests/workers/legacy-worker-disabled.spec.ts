import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { repositoryPath } from '../repositoryPath'

describe('legacy worker placeholders', () => {
  it('does not report success for known placeholder worker paths', async () => {
    const workerSource = (
      await Promise.all([
        readFile(repositoryPath('apps/core/src/workers/index.ts'), 'utf8'),
        readFile(repositoryPath('apps/core/src/workers/workerJobContext.ts'), 'utf8'),
        readFile(repositoryPath('apps/core/src/workers/factories/coreWorkers.ts'), 'utf8'),
        readFile(repositoryPath('apps/core/src/workers/factories/laneWorkers.ts'), 'utf8'),
      ])
    ).join('\n')
    const typeProcessorSource = await readFile(
      repositoryPath('apps/core/src/workers/types.ts'),
      'utf8'
    )
    const source = `${workerSource}\n${typeProcessorSource}`

    expect(source).not.toContain('TODO-implement-ingest-logic')
    expect(source).not.toContain('Simulate processing')
    expect(source).not.toContain('tasks_generated: 0')
    expect(source).toContain('disabledWorkerResult')
    expect(source).toContain('disabledLegacyJob')
  })
})
