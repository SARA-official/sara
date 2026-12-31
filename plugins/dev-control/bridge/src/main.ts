import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseBridgeConfig, type BridgeConfig } from './bridge-config.js'
import {
  BridgeRuntime,
  FailClosedEngineAdapter,
  fetchHostTransport,
  probeOnlyCommandAuthority,
  reconcileTerminalResults,
} from './bridge-runtime.js'
import {
  BridgeCommandDispatcher,
  type AdapterResultReport,
  type HostResultSigner,
} from './command-dispatcher.js'
import type { ContractRecord } from './protocol-contract-adapter.js'
import { openSqliteCommandResultStore } from './sqlite-command-results.js'
import { openSqliteDurableSpool } from './sqlite-spool.js'
import type { Clock } from './types.js'

/**
 * The bridge process: `node dist/bridge/src/main.js --config /absolute/bridge.json`.
 *
 * It refuses to start on an invalid configuration or an exposed key file, opens the SQLite command
 * ledger and the SQLite result spool in separate 0700 directories, re-queues any terminal result
 * the ledger holds but the spool never received, and then polls Core and drains the spool until
 * SIGTERM or SIGINT. Engine adapters are fail-closed: an `adapter.probe` is answered with
 * `ADAPTER_UNAVAILABLE` and nothing is spawned.
 */

const clock: Clock = { now: () => Date.now() }

const log = (event: string, detail: Readonly<Record<string, unknown>> = {}): void => {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`)
}

const configPathFromArguments = (argv: readonly string[]): string => {
  const index = argv.indexOf('--config')
  const path = index >= 0 ? argv[index + 1] : undefined
  if (path === undefined || path.length === 0) throw new Error('Usage: main.js --config <path>')
  return path
}

/**
 * Reads an owner-only file through one descriptor, so the file that was checked is the file that is
 * read: a regular file, owned by this process's user, with no group or other permission bits.
 */
const readOwnerOnlyFile = (path: string, label: string): Buffer => {
  const descriptor = openSync(path, 'r')
  try {
    const stat = fstatSync(descriptor)
    const uid = process.getuid?.()
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid))
      throw new Error(`${label} must be a regular file owned by and readable only by its owner.`)
    return readFileSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

const hostSignerFrom = (config: BridgeConfig): HostResultSigner => {
  const privateKey = createPrivateKey(
    readOwnerOnlyFile(config.hostKey.privateKeyPath, 'host_key.private_key_path')
  )
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('The host key must be Ed25519.')
  const publicKeyBase64 = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64')
  return {
    keyId: config.hostKey.keyId,
    publicKeyBase64,
    sign: async (payload) =>
      sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64'),
  }
}

const buildSha256 = (): string => {
  try {
    return createHash('sha256')
      .update(readFileSync(process.argv[1] ?? ''))
      .digest('hex')
  } catch {
    return createHash('sha256').update('dev-control-bridge').digest('hex')
  }
}

const ownedDirectory = (path: string): string => {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}

export const runBridge = async (argv: readonly string[]): Promise<void> => {
  const configPath = configPathFromArguments(argv)
  const config = parseBridgeConfig(
    JSON.parse(readOwnerOnlyFile(configPath, 'The bridge configuration').toString('utf8'))
  )
  const signer = hostSignerFrom(config)
  ownedDirectory(config.stateDirectory)
  const store = await openSqliteCommandResultStore({
    rootDirectory: ownedDirectory(join(config.stateDirectory, 'ledger')),
    clock,
  })
  const spool = await openSqliteDurableSpool<ContractRecord>({
    rootDirectory: ownedDirectory(join(config.stateDirectory, 'spool')),
    clock,
  })
  const reconciled = await reconcileTerminalResults({ ledger: store, spool, clock })
  log('bridge.reconciled', { examined: reconciled.examined, enqueued: reconciled.enqueued })

  const report = (result: AdapterResultReport) => dispatcher.report(result)
  const dispatcher: BridgeCommandDispatcher = new BridgeCommandDispatcher({
    hostId: config.hostId,
    projectKey: config.projectKey,
    clock,
    commandKey: config.commandKey,
    commandAuthority: probeOnlyCommandAuthority,
    hostSigner: signer,
    store,
    upstream: spool,
    adapters: [
      new FailClosedEngineAdapter('claude_code', report),
      new FailClosedEngineAdapter('codex', report),
    ],
  })
  const runtime = new BridgeRuntime({
    hostId: config.hostId,
    clock,
    signer,
    transport: fetchHostTransport(config.coreUrl),
    dispatcher,
    spool,
    buildSha256: buildSha256(),
    pollIntervalMs: config.pollIntervalMs,
    log,
  })

  let closing: Promise<void> | null = null
  const shutdown = (code: number): Promise<void> => {
    closing ??= (async () => {
      await runtime.stop()
      await Promise.allSettled([spool.close(), store.close()])
      log('bridge.stopped', { exit_code: code })
      process.exitCode = code
    })()
    return closing
  }
  process.once('SIGTERM', () => void shutdown(0))
  process.once('SIGINT', () => void shutdown(0))
  log('bridge.started', {
    host_id: config.hostId,
    project_key: config.projectKey,
    core_url: config.coreUrl,
    poll_interval_ms: config.pollIntervalMs,
  })
  runtime.start((error) => {
    log('bridge.fatal', { error: error instanceof Error ? error.name : 'error' })
    void shutdown(1)
  })
}

runBridge(process.argv.slice(2)).catch((error: unknown) => {
  log('bridge.refused_to_start', {
    error: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error',
  })
  process.exitCode = 1
})
