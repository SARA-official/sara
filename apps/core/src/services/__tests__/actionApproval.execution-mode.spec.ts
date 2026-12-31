import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

describe('ActionApprovalService execution mode contract', () => {
  it('supports execute_now, resume_only, and record_only branches', async () => {
    const filePath = path.resolve(process.cwd(), 'src/services/ActionApprovalService.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain(
      "export type ApprovalExecutionMode = 'execute_now' | 'resume_only' | 'record_only'"
    )
    expect(source).toContain(
      "const executionMode: ApprovalExecutionMode = input.executionMode ?? 'execute_now'"
    )
    expect(source).toContain("if (executionMode === 'execute_now')")
    expect(source).toContain('approval_execution_mode: executionMode')
    expect(source).toContain("record_only: executionMode === 'record_only'")
    expect(source).toContain(
      'execution_status: result ? result.execution.status : `skipped_${executionMode}`'
    )
    expect(source).toContain(
      'resume_only is not allowed for blocked workflow actions. Use execute_now.'
    )
    expect(source).toContain('resume_only requires a waiting agent run linked to this approval.')
  })
})
