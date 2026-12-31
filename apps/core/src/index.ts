/**
 * SARA Core - Main Entry Point
 *
 * Starts the Fastify server and initializes all services
 */

// Must stay the FIRST import: it snapshots the root-managed process identity
// (SARA_RUNTIME_ENVIRONMENT, SARA_PROCESS_NAME, ...) before `dotenv/config` below can fill
// process.env from a .env file. Runtime ownership and the plugin publisher-key deployment binding
// (plugins/catalog/trusted-publisher-keys.ts) must never come from an env file.
import './config/runtimeEnvironment'

const loadOnly = process.env.SARA_CORE_LOAD_ONLY === '1'
require('dotenv/config')

if (loadOnly) {
  // Redis clients are created during module evaluation. Use the existing disconnected
  // database and lazy Redis configuration before loading the server graph.
  process.env.SARA_UNIT_TESTS = '1'
  delete process.env.SARA_INTEGRATION_TESTS
}

// Core runs as CommonJS. Keep the startup order while configuring load-only before evaluation.
const { startServer } = require('./server') as typeof import('./server')
const { startEventLoopLagProbe } = require('./observability/eventLoopLagProbe') as
  typeof import('./observability/eventLoopLagProbe')
const { assertEncryptionKeyRingsConfigured } = require('./security/VersionedKeyRing') as
  typeof import('./security/VersionedKeyRing')

if (!loadOnly) {
  startEventLoopLagProbe()

  async function main() {
    // Validate cryptographic authority before opening listeners.
    assertEncryptionKeyRingsConfigured()
    await startServer()
  }

  main().catch((error) => {
    console.error('Failed to start server:', error instanceof Error ? error.message : 'startup error')
    process.exit(1)
  })
}
