import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  createDbStatementCounterScope,
  DEFAULT_REQUEST_STATEMENT_WARN_THRESHOLD,
  isDbStatementCounterLoggingEnabled,
} from '../config/db-statement-counter'

/** Registered before auth/routes: callback continuation propagates ALS to the whole request. */
export function registerDbRequestStatements(server: FastifyInstance): void {
  if (!isDbStatementCounterLoggingEnabled()) return
  const raw = process.env.DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD
  const threshold = raw === undefined ? DEFAULT_REQUEST_STATEMENT_WARN_THRESHOLD : Number(raw)
  if (!Number.isSafeInteger(threshold) || threshold < 0 || raw?.trim() === '') {
    throw new Error('DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD must be a nonnegative integer')
  }
  const scopes = new WeakMap<FastifyRequest, ReturnType<typeof createDbStatementCounterScope>>()
  server.addHook('onRequest', (request, _reply, done) => {
    const scope = createDbStatementCounterScope(request.routeOptions.url ?? 'unknown')
    scopes.set(request, scope)
    scope.run(done)
  })
  server.addHook('onResponse', (request, reply, done) => {
    const snapshot = scopes.get(request)?.snapshot()
    scopes.delete(request)
    const count = snapshot?.wire ?? 0
    // Templates only: URLs/query strings, SQL and parameters may contain private data.
    request.log.info({
      event: 'database.request_statements',
      route: request.routeOptions.url ?? '<unmatched>',
      method: request.method,
      status_code: reply.statusCode,
      wire: count,
      total: snapshot?.total ?? 0,
      shapes_total: snapshot?.shapes_total ?? 0,
      shapes: snapshot?.shapes ?? [],
      count_scope: 'shared_pg_client_calls_including_tenant_context',
    }, 'Request database statement counts')
    if (count > threshold) {
      // Templates only: URLs/query strings, SQL and parameters may contain private data.
      request.log.warn({
        event: 'database.request_statement_threshold',
        route: request.routeOptions.url ?? '<unmatched>',
        method: request.method,
        status_code: reply.statusCode,
        statement_count: count,
        threshold,
        count_scope: 'shared_pg_client_calls_including_tenant_context',
      }, 'Request exceeded database statement threshold')
    }
    done()
  })
}
