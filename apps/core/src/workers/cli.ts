import { isHotWorker } from '../config/demoHot'
/**
 * Worker CLI
 *
 * Command-line interface for starting BullMQ workers
 * Usage: pnpm run worker
 */

import './importTiming'
import { startAllWorkers, stopAllWorkers, startWorkerDrainMonitoring } from './index'
import { env } from '../config/env'
import { startEmailIndexSweep } from './emailIndexSweep'
import { startKnowledgeSearchRefresh } from './knowledgeSearchRefresh'
import { assertEncryptionKeyRingsConfigured } from '../security/VersionedKeyRing'

let endHotRecovery: (() => void) | undefined
let shutdownPromise: Promise<void> | null = null
let stopEmailIndexSweep: ReturnType<typeof startEmailIndexSweep> | undefined
let stopKnowledgeSearchRefresh: ReturnType<typeof startKnowledgeSearchRefresh> | undefined

function shutdown(signal: 'SIGINT' | 'SIGTERM'): void {
  if (shutdownPromise) {
    console.log(`\n🛑 Received ${signal} while shutdown is already in progress`)
    return
  }

  shutdownPromise = (async () => {
    console.log(`\n\n🛑 Received ${signal}, shutting down workers...`)
    try {
      endHotRecovery?.()
      await Promise.all([stopEmailIndexSweep?.(), stopKnowledgeSearchRefresh?.()])
      await stopAllWorkers()
      process.exit(0)
    } catch (error) {
      console.error(
        '❌ Failed to stop workers cleanly:',
        error instanceof Error ? error.message : String(error)
      )
      process.exit(1)
    }
  })()
}

async function main() {
  console.log('🎯 SARA Core - Worker Process')
  console.log('=============================\n')

  // Log Heartbeat status
  if (env.HEARTBEAT_ENABLED) {
    console.log('💓 Heartbeat Runtime: ENABLED')
    console.log(`   Interval: ${env.HEARTBEAT_INTERVAL_SECONDS}s`)
    console.log(`   Lease: ${env.HEARTBEAT_LEASE_SECONDS}s`)
    console.log(
      `   Batch sizes: connector=${env.HEARTBEAT_BATCH_CONNECTOR}, spam=${env.HEARTBEAT_BATCH_SPAM}, gate=${env.HEARTBEAT_BATCH_GATE}, enrich=${env.HEARTBEAT_BATCH_ENRICH}, feed=${env.HEARTBEAT_BATCH_FEED}, assetExtract=${env.HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE}, activityAggregate=${env.HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE}`
    )
    console.log(
      `   Activity aggregate: enabled=${env.HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED}, interval=${env.HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS}s\n`
    )
  } else {
    console.log('💓 Heartbeat Runtime: DISABLED\n')
  }

  try {
    assertEncryptionKeyRingsConfigured()
    // Initialize the selected chat reader after module setup and before accepting any job.
    if (isHotWorker) {
      await import('../ai-employees/canonical/start/currentInput')
    }
    await startAllWorkers()
    if (!isHotWorker) {
      stopEmailIndexSweep = startEmailIndexSweep()
      stopKnowledgeSearchRefresh = startKnowledgeSearchRefresh()
    } else {
      const { startHotChatRecovery } = await import('../services/chat/executionOwnership/recovery')
      endHotRecovery = startHotChatRecovery()
    }
    let emailIndexPaused = false
    const drainControl = startWorkerDrainMonitoring({
      drain: async () => {
        emailIndexPaused = true
        await Promise.all([stopEmailIndexSweep?.drain(), stopKnowledgeSearchRefresh?.drain()])
      },
      resume: () => {
        if (!isHotWorker && emailIndexPaused && !shutdownPromise) {
          stopEmailIndexSweep = startEmailIndexSweep()
          stopKnowledgeSearchRefresh = startKnowledgeSearchRefresh()
          emailIndexPaused = false
        }
      },
    })

    // Keep the process running
    console.log('\n✅ Workers are running. Press Ctrl+C to stop.')

    // Graceful shutdown
    process.on('SIGINT', () => { drainControl?.stop(); shutdown('SIGINT') })
    process.on('SIGTERM', () => { drainControl?.stop(); shutdown('SIGTERM') })
  } catch (error) {
    console.error('❌ Failed to start workers:', error)
    process.exit(1)
  }
}

main()
