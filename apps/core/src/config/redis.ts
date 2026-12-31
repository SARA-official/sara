import { hotChatQueue, hotSocketUrl, isDemoHot } from './demoHot'
/**
 * Redis Configuration
 *
 * Redis connection setup for BullMQ job queues
 */

import Redis from 'ioredis'
import { env } from './env'

/**
 * Create and configure Redis connection
 * Falls back to mock connection if Redis is not available (for development)
 */
export function createRedisConnection(): Redis {
  const unitTestConnectionBlocked =
    process.env.SARA_UNIT_TESTS === '1' && process.env.SARA_INTEGRATION_TESTS !== '1'
  // If Redis URL is not provided, log a warning but continue
  // This allows development without Redis
  if (!env.REDIS_URL) {
    console.warn('⚠️  REDIS_URL not set. BullMQ queues will not work without Redis.')
    console.warn('   Set REDIS_URL in .env or run Redis locally:')
    console.warn('   docker run -d -p 6379:6379 redis:alpine')
  }

  const redis = new Redis(
    unitTestConnectionBlocked ? 'redis://127.0.0.1:1' : env.REDIS_URL || 'redis://localhost:6379',
    {
      lazyConnect: unitTestConnectionBlocked,
      enableOfflineQueue: !unitTestConnectionBlocked,
      connectTimeout: unitTestConnectionBlocked ? 100 : 10_000,
      maxRetriesPerRequest: 3,
      retryStrategy: (times) => {
        if (unitTestConnectionBlocked) return null
        if (times > 3) {
          console.error('❌ Redis connection failed after 3 retries')
          return null // Stop retrying
        }
        return Math.min(times * 100, 3000) // Exponential backoff
      },
      reconnectOnError: (err) => {
        const targetError = 'READONLY'
        if (err.message.includes(targetError)) {
          // Only reconnect when the error contains "READONLY"
          return true
        }
        return false
      },
    }
  )

  redis.on('connect', () => {
    console.log('✅ Redis connected successfully')
  })

  redis.on('error', (err) => {
    console.error('❌ Redis connection error:', err.message)
  })

  redis.on('close', () => {
    console.log('🔌 Redis connection closed')
  })

  return redis
}

/**
 * Create Redis connection for BullMQ.
 * BullMQ requires maxRetriesPerRequest to be null for blocking commands.
 */
export function createBullMQRedisConnection(url = env.REDIS_URL): Redis {
  const unitTestConnectionBlocked =
    process.env.SARA_UNIT_TESTS === '1' && process.env.SARA_INTEGRATION_TESTS !== '1'
  if (!url) {
    console.warn('⚠️  REDIS_URL not set. BullMQ queues will not work without Redis.')
    console.warn('   Set REDIS_URL in .env or run Redis locally:')
    console.warn('   docker run -d -p 6379:6379 redis:alpine')
  }

  const redis = new Redis(
    unitTestConnectionBlocked ? 'redis://127.0.0.1:1' : url || 'redis://localhost:6379',
    {
      lazyConnect: unitTestConnectionBlocked,
      enableOfflineQueue: !unitTestConnectionBlocked,
      connectTimeout: unitTestConnectionBlocked ? 100 : 10_000,
      maxRetriesPerRequest: null,
      retryStrategy: (times) => {
        if (unitTestConnectionBlocked) return null
        if (times > 3) {
          console.error('❌ Redis (BullMQ) connection failed after 3 retries')
          return null
        }
        return Math.min(times * 100, 3000)
      },
      reconnectOnError: (err) => {
        const targetError = 'READONLY'
        if (err.message.includes(targetError)) {
          return true
        }
        return false
      },
    }
  )

  redis.on('connect', () => {
    console.log('✅ Redis (BullMQ) connected successfully')
  })

  redis.on('error', (err) => {
    console.error('❌ Redis (BullMQ) connection error:', err.message)
  })

  redis.on('close', () => {
    console.log('🔌 Redis (BullMQ) connection closed')
  })

  return redis
}

/**
 * Redis singleton instance
 */
let redisInstance: Redis | null = null
let bullmqRedisInstance: Redis | null = null
let hotChatRedis: Redis | null = null

export function getRedisConnection(): Redis {
  if (!redisInstance) {
    redisInstance = createRedisConnection()
  }
  return redisInstance
}

export function getBullMQRedisConnection(queue?: string): Redis {
  if (isDemoHot && queue === hotChatQueue) {
    return hotChatRedis ??= createBullMQRedisConnection(hotSocketUrl)
  }
  if (!bullmqRedisInstance) {
    bullmqRedisInstance = createBullMQRedisConnection()
  }
  return bullmqRedisInstance
}

/**
 * Close Redis connection
 */
export async function closeRedisConnection(): Promise<void> {
  if (redisInstance) {
    await redisInstance.quit()
    redisInstance = null
  }
  if (hotChatRedis) {
    await hotChatRedis.quit()
    hotChatRedis = null
  }
  if (bullmqRedisInstance) {
    await bullmqRedisInstance.quit()
    bullmqRedisInstance = null
  }
}
