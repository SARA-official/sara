import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

describe('Workflow runtime API surface', () => {
  it('exposes run detail and trace endpoints on /api/automations/runs', async () => {
    const filePath = path.resolve(process.cwd(), 'src/routes/workflow-builder.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain('/api/automations/runs/:id')
    expect(source).toContain('/api/automations/runs/:id/trace')
    expect(source).toContain('workflowBuilderService.getRunTrace')
  })
})
