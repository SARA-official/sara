import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

describe('Automation runNow cutover guard', () => {
  it('requires compiled workflow IR and delegates to WorkflowRuntimeService queue', async () => {
    const filePath = path.resolve(process.cwd(), 'src/services/AutomationService.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain('WORKFLOW_COMPILED_IR_MISSING')
    expect(source).toContain("await import('./workflow/WorkflowRuntimeService')")
    expect(source).toContain('workflowRuntimeService.enqueueWorkflowRun')
  })
})
