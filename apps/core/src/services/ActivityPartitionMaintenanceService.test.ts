import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

describe('activity partition maintenance integration seam', () => {
  it('calls the reviewed database maintenance function from the heartbeat tick', () => {
    const source = readFileSync(resolve(__dirname, '../heartbeat/tickJob.ts'), 'utf8')

    expect(source).toContain('ACTIVITY_EVENT_FUTURE_PARTITION_MONTHS')
    expect(source).toContain(
      'const createdPartitionCount = await ensureActivityEventPartitions(\n      db,\n      ACTIVITY_EVENT_FUTURE_PARTITION_MONTHS\n    )'
    )
    expect(source).toContain('Activity partition maintenance:')
  })
})
