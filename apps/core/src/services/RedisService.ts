/**
 * Redis Service
 *
 * Wrapper for Redis operations and health checks
 */

import { getRedisConnection } from '../config/redis';
import Redis from 'ioredis';

export class RedisService {
  private redis: Redis;

  constructor() {
    this.redis = getRedisConnection();
  }

  /**
   * Check Redis connection health
   */
  async healthCheck(): Promise<{
    status: 'healthy' | 'unhealthy';
    latency: number;
    error?: string;
  }> {
    const startTime = Date.now();

    try {
      await this.redis.ping();
      const latency = Date.now() - startTime;

      return {
        status: 'healthy',
        latency,
      };
    } catch (error) {
      const latency = Date.now() - startTime;
      return {
        status: 'unhealthy',
        latency,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get Redis instance for direct operations
   */
  getRedis(): Redis {
    return this.redis;
  }
}

// Export singleton instance
export const redisService = new RedisService();
