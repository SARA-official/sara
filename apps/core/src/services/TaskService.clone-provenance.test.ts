import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const serviceSource = readFileSync(join(__dirname, 'TaskService.ts'), 'utf8')
const cloneTaskSource = serviceSource.match(
  /async cloneTask\([\s\S]+?(?=\n {2}\/\*\*|\n {2}async [A-Za-z])/u
)?.[0]

describe('TaskService clone provenance', () => {
  it('does not copy an origin proposal onto the cloned Task', () => {
    expect(cloneTaskSource).toBeDefined()
    expect(cloneTaskSource).toContain('origin_proposal_id: null')
    expect(cloneTaskSource).not.toContain('origin_proposal_id: source.origin_proposal_id')
  })
})
