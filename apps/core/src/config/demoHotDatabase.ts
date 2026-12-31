// Validate the effective identity once per physical pool connection. Tenant and
// user authorization still run on the ordinary hardened checkout path. PostgreSQL
// enforces current ownership on each protected operation, including stale pools.
import type { PoolClient } from 'pg'
import { isDemoHot } from './demoHot'

export function hotPoolIdentity(url: URL, privileged: boolean) {
  if (!isDemoHot) return {}
  const login = privileged ? 'sara_demo_hot_ops' : 'sara_demo_hot'
  const role = privileged ? 'sara_platform_admin' : 'sara_app'
  const generation = process.env.SARA_HOT_GENERATION
  const sha = process.env.BUILD_COMMIT
  if (url.hostname !== '127.0.0.1' || url.port !== '55322' || url.pathname !== '/postgres' ||
      url.username !== login || !url.password) throw new Error('DEMO_HOT_CONNECTION_TARGET_INVALID')
  return {
    verify(client: PoolClient, done: (error?: Error) => void) {
      client.query(`select session_user as login, current_user as role, current_database() as db,
          current_setting('sara.hot_generation', true) as generation,
          current_setting('sara.hot_release_sha', true) as sha, public.demo_hot_chat_generation()::text as active, public.app_is_platform_admin() as admin`)
        .then(({ rows: [bound] }) => {
          if (bound?.login !== login || bound.role !== role || bound.db !== 'postgres' ||
              bound.generation !== generation || bound.active !== generation || bound.sha !== sha || bound.admin !== privileged) {
            return done(new Error('DEMO_HOT_CONNECTION_IDENTITY_MISMATCH'))
          }
          done()
        }, () => done(new Error('DEMO_HOT_CONNECTION_IDENTITY_UNAVAILABLE')))
    },
  }
}
