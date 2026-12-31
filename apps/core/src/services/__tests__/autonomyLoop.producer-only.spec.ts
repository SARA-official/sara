import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

describe('AutonomyLoopService producer-only guard', () => {
  it('tick produces runs and does not execute tools directly', async () => {
    const filePath = path.resolve(process.cwd(), 'src/services/AutonomyLoopService.ts')
    const source = await fs.readFile(filePath, 'utf8')

    const start = source.indexOf('async tick(')
    const end = source.indexOf('async listRuns(')
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)

    const tickBody = source.slice(start, end)
    expect(tickBody).toContain('agenticEngineService.createRun')
    expect(tickBody).not.toContain('coreEngine.execute(')
    expect(tickBody).not.toContain("insertInto('action_log')")
  })

  it('service file has no direct approval execute handlers', async () => {
    const filePath = path.resolve(process.cwd(), 'src/services/AutonomyLoopService.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).not.toContain('async approveAction(')
    expect(source).not.toContain('async rejectAction(')
    expect(source).not.toContain('async listApprovals(')
  })
})
