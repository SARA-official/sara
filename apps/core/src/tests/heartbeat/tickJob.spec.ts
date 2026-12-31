/**
 * Heartbeat Tick Job Tests
 *
 * Tests for tick job data creation and options.
 *
 * Spec: docs/heartbeat-dev-v1/01-runtime-foundation.md
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, it, expect } from 'vitest'
import { createTickJobData, TICK_JOB_KEY, getDefaultTickJobOptions } from '../../heartbeat/tickJob'

describe('Heartbeat Tick Job', () => {
  describe('createTickJobData', () => {
    it('should create valid tick job data', () => {
      const workerId = 'heartbeat-test-123'
      const tickNumber = 5

      const data = createTickJobData(workerId, tickNumber)

      expect(data.worker_id).toBe(workerId)
      expect(data.tick_number).toBe(tickNumber)
      expect(data.tick_started_at).toBeTruthy()
    })

    it('should create ISO timestamp', () => {
      const data = createTickJobData('test-worker', 1)

      const timestamp = new Date(data.tick_started_at)
      expect(timestamp).toBeInstanceOf(Date)
      expect(Number.isNaN(timestamp.getTime())).toBe(false)
    })

    it('should generate unique timestamps', async () => {
      const data1 = createTickJobData('test-worker', 1)

      // `setTimeout(…, 2)` does not guarantee two milliseconds. Node fires the timer immediately
      // when the event loop is already past the due time at scheduling, so both `new Date()` calls
      // can land in the same millisecond and produce identical ISO strings. Measured over 200,000
      // runs of exactly this sequence: 55 collisions (~1 in 3,600), 2,479 timers firing earlier
      // than requested, shortest observed gap 0.0161 ms. The old comment described a guarantee the
      // timer does not give, and the assertion failed about once every 3,600 CI runs for no defect.
      //
      // Waiting on the clock instead of on a duration keeps the assertion sharp: a factory that
      // returned a fixed timestamp would still fail it. The loop exits within a few milliseconds.
      const firstMs = Date.parse(data1.tick_started_at)
      while (Date.now() <= firstMs) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }

      const data2 = createTickJobData('test-worker', 1)

      expect(data1.tick_started_at).not.toBe(data2.tick_started_at)
    })

    it('should increment tick numbers', () => {
      const data1 = createTickJobData('test-worker', 1)
      const data2 = createTickJobData('test-worker', 2)
      const data3 = createTickJobData('test-worker', 3)

      expect(data1.tick_number).toBe(1)
      expect(data2.tick_number).toBe(2)
      expect(data3.tick_number).toBe(3)
    })
  })

  describe('TICK_JOB_KEY', () => {
    it('should have stable key value', () => {
      expect(TICK_JOB_KEY).toBe('heartbeat-tick-repeatable')
    })

    it('should be a string', () => {
      expect(typeof TICK_JOB_KEY).toBe('string')
    })
  })

  describe('getDefaultTickJobOptions', () => {
    it('should create options for interval in seconds', () => {
      const options = getDefaultTickJobOptions(60)

      expect(options.every).toBe(60000) // 60 seconds in ms
      expect(options.jobId).toBe(TICK_JOB_KEY)
    })

    it('should handle different intervals', () => {
      const opts1 = getDefaultTickJobOptions(60)
      const opts2 = getDefaultTickJobOptions(120)
      const opts3 = getDefaultTickJobOptions(300)

      expect(opts1.every).toBe(60000)
      expect(opts2.every).toBe(120000)
      expect(opts3.every).toBe(300000)
    })

    it('should use stable job ID', () => {
      const options1 = getDefaultTickJobOptions(60)
      const options2 = getDefaultTickJobOptions(120)

      expect(options1.jobId).toBe(options2.jobId)
      expect(options1.jobId).toBe(TICK_JOB_KEY)
    })
  })

  describe('agent runtime reentry integration seam', () => {
    it('Passes the task safety interval and records both candidate counts in the lane', () => {
      const source = readFileSync(resolve(__dirname, '../../heartbeat/tickJob.ts'), 'utf8')
      const start = source.indexOf("if (!isHeartbeatLaneEnabled(config, 'ai_employee.runtime_reentry'))")
      const end = source.indexOf('const budgetExpiryResult', start)
      expect(start).toBeGreaterThan(-1)
      expect(end).toBeGreaterThan(start)
      const lane = source.slice(start, end)
      const call = lane.slice(lane.indexOf('await processAiEmployeeRuntimeReentry('), lane.indexOf('nextTaskCursor = reentryResult'))
      expect(call).toContain("taskSafetySweepSeconds: Number(process.env.HEARTBEAT_TASK_SAFETY_SWEEP_SECONDS || '900')")
      const trace = lane.slice(lane.indexOf('laneResults.push({'), lane.indexOf('job.log(', lane.indexOf('laneResults.push({')))
      expect(trace).toContain('task_candidates: reentryResult.taskCandidates')
      expect(trace).toContain('task_safety_candidates: reentryResult.taskSafetyCandidates')
    })

    it('runs P06 recovery and P07 wait consumption before legacy chat recovery', () => {
      const source = readFileSync(resolve(__dirname, '../../heartbeat/tickJob.ts'), 'utf8')
      const lane = source.slice(
        source.indexOf("if (!isHeartbeatLaneEnabled(config, 'ai_employee.runtime_reentry'))"),
        source.indexOf('const budgetExpiryResult')
      )
      const canonicalReentry = lane.indexOf('await processAiEmployeeRuntimeReentry(')
      const legacyChatRecovery = lane.indexOf(
        'await aiEmployeeChatRunRecoveryService.recoverStuckChatRuns('
      )

      // P06 owns the production reorder. This seam intentionally fails on the P08-only tree until
      // that remediation is integrated: legacy recovery must not race ahead of interrupted-step
      // recovery and durable wait consumption.
      expect(canonicalReentry).toBeGreaterThan(-1)
      expect(legacyChatRecovery).toBeGreaterThan(canonicalReentry)
    })
  })

  it('dispatches connector.fetch through the runtime-derived connector queue', () => {
    const source = readFileSync(resolve(__dirname, '../../heartbeat/tickJob.ts'), 'utf8')
    expect(source).toContain(
      "queueName: getRuntimeHeartbeatQueueName('connector', runtimeEnvironment)"
    )
    expect(source).toContain(
      "queueName === getRuntimeHeartbeatQueueName('connector', runtimeEnvironment)"
    )
    expect(source).toContain(
      "queueName: getRuntimeHeartbeatQueueName('prepared_advance', runtimeEnvironment)"
    )
  })
})
