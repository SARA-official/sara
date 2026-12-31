import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  FAILED_JOB_RETENTION,
  describeFailedRetention,
  failedJobRetention,
  failedRetentionKindForQueue,
} from './failedRetention'

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path)
    return /\.(ts|tsx)$/u.test(name) && !/\.(test|spec)\.tsx?$/u.test(name) ? [path] : []
  })
}

describe('failed job retention', () => {
  it('is bounded by count and age for every kind', () => {
    for (const kind of Object.keys(FAILED_JOB_RETENTION) as (keyof typeof FAILED_JOB_RETENTION)[]) {
      const option = failedJobRetention(kind)
      expect(option).toEqual({
        count: FAILED_JOB_RETENTION[kind].count,
        age: FAILED_JOB_RETENTION[kind].age,
      })
      expect(option.count).toBeGreaterThan(0)
      expect(option.age).toBeGreaterThan(0)
    }
  })

  it('names the limit per queue in the text the queue table shows', () => {
    expect(failedRetentionKindForQueue('queue.demo.heartbeat.prepared')).toBe('heartbeat')
    expect(failedRetentionKindForQueue('queue.demo.ai_employee.run')).toBe('default')
    expect(describeFailedRetention('queue.demo.heartbeat.prepared')).toBe(
      'letzte 1000, höchstens 14 Tage'
    )
    expect(describeFailedRetention('queue.demo.ai_employee.run')).toBe(
      'letzte 5000, höchstens 30 Tage'
    )
  })

  it('leaves no queue add that keeps failed jobs forever (removeOnFail: false) outside the explicit heartbeat override', () => {
    const root = join(__dirname, '..')
    const offenders = sourceFiles(root)
      .filter((file) => /removeOnFail:\s*false\b/u.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file))
    expect(offenders).toEqual([])
  })
})
