import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'

describe('prepared queue retry ownership', () => {
  it('keeps BullMQ single-attempt while prepared_job owns retries', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/queues/index.ts'), 'utf8')
    expect(source).toMatch(/queue\.heartbeat\.asset_extract'[\s\S]{0,120}\{ singleAttempt: true \}/)
    expect(source).toMatch(/queue\.heartbeat\.object_enrich'[\s\S]{0,120}\{ singleAttempt: true \}/)
    expect(source).toMatch(/queue\.heartbeat\.prepared'[\s\S]{0,120}\{ singleAttempt: true \}/)
  })
})
