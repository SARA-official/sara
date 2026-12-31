import { isAbsolute } from 'node:path'

/**
 * The bridge process configuration: one JSON file, validated completely before anything opens.
 *
 * The file carries no secret. The host's Ed25519 private key is named by path and read by
 * `main.ts`, which refuses a key file readable by anyone but its owner; Core's command key appears
 * only as its public half. Core must be reached over loopback: the bridge speaks plain HTTP to a
 * Core on the same host and never to a network address, so there is no TLS or proxy question to get
 * wrong.
 */
export interface BridgeConfig {
  readonly coreUrl: string
  readonly hostId: string
  readonly projectKey: string
  readonly hostKey: { readonly keyId: string; readonly privateKeyPath: string }
  readonly commandKey: { readonly keyId: string; readonly publicKeyBase64: string }
  readonly stateDirectory: string
  readonly pollIntervalMs: number
}

export class BridgeConfigError extends Error {
  override readonly name = 'BridgeConfigError'
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const PROJECT = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost'])

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new BridgeConfigError(`${label} must be an object.`)
  return value as Record<string, unknown>
}

const exactKeys = (value: Record<string, unknown>, keys: readonly string[], label: string) => {
  const unknown = Object.keys(value).filter((key) => !keys.includes(key))
  if (unknown.length > 0)
    throw new BridgeConfigError(`${label} has unknown keys: ${unknown.join(', ')}.`)
}

const text = (value: unknown, label: string, max = 4096): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > max)
    throw new BridgeConfigError(`${label} must be a non-empty string.`)
  return value
}

const absolutePath = (value: unknown, label: string): string => {
  const path = text(value, label)
  if (!isAbsolute(path)) throw new BridgeConfigError(`${label} must be an absolute path.`)
  return path
}

export const parseBridgeConfig = (raw: unknown): BridgeConfig => {
  const root = record(raw, 'config')
  exactKeys(
    root,
    [
      'core_url',
      'host_id',
      'project_key',
      'host_key',
      'command_key',
      'state_directory',
      'poll_interval_ms',
    ],
    'config'
  )
  const coreUrlText = text(root.core_url, 'core_url', 2048)
  let coreUrl: URL
  try {
    coreUrl = new URL(coreUrlText)
  } catch {
    throw new BridgeConfigError('core_url is not a URL.')
  }
  if (coreUrl.protocol !== 'http:' || !LOOPBACK_HOSTS.has(coreUrl.hostname))
    throw new BridgeConfigError('core_url must be http:// on a loopback address.')
  if (
    coreUrl.username ||
    coreUrl.password ||
    coreUrl.search ||
    coreUrl.hash ||
    coreUrl.pathname !== '/'
  )
    throw new BridgeConfigError('core_url must be an origin without path, query or credentials.')

  const hostId = text(root.host_id, 'host_id', 36)
  if (!UUID.test(hostId)) throw new BridgeConfigError('host_id must be a UUID.')
  const projectKey = text(root.project_key, 'project_key', 100)
  if (!PROJECT.test(projectKey)) throw new BridgeConfigError('project_key is not a project key.')

  const hostKey = record(root.host_key, 'host_key')
  exactKeys(hostKey, ['key_id', 'private_key_path'], 'host_key')
  const commandKey = record(root.command_key, 'command_key')
  exactKeys(commandKey, ['key_id', 'public_key_base64'], 'command_key')
  const publicKeyBase64 = text(commandKey.public_key_base64, 'command_key.public_key_base64', 44)
  const decoded = Buffer.from(publicKeyBase64, 'base64')
  if (decoded.length !== 32 || decoded.toString('base64') !== publicKeyBase64)
    throw new BridgeConfigError('command_key.public_key_base64 must be a raw Ed25519 public key.')

  const pollIntervalMs = root.poll_interval_ms ?? 5_000
  if (
    typeof pollIntervalMs !== 'number' ||
    !Number.isSafeInteger(pollIntervalMs) ||
    pollIntervalMs < 500 ||
    pollIntervalMs > 300_000
  )
    throw new BridgeConfigError('poll_interval_ms must be an integer between 500 and 300000.')

  return Object.freeze({
    coreUrl: coreUrl.origin,
    hostId,
    projectKey,
    hostKey: Object.freeze({
      keyId: text(hostKey.key_id, 'host_key.key_id', 200),
      privateKeyPath: absolutePath(hostKey.private_key_path, 'host_key.private_key_path'),
    }),
    commandKey: Object.freeze({
      keyId: text(commandKey.key_id, 'command_key.key_id', 200),
      publicKeyBase64,
    }),
    stateDirectory: absolutePath(root.state_directory, 'state_directory'),
    pollIntervalMs,
  })
}
