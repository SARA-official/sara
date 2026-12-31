import { createPrivateKey, createPublicKey } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import { Ed25519PublicKeyBase64Schema, UuidSchema } from '@sara/plugin-contracts'
import { z } from 'zod'

import { resolveRootManagedRuntimeEnvironment } from '../../config/runtimeEnvironment'
import { HostBridgeRelay } from './relay'

/**
 * Configuration for the plugin host bridge relay, and the deployment rule that decides whether it
 * may exist in this process at all.
 *
 * One environment variable names one JSON file. The file names the Core command-signing key by
 * path and lists the enrolled hosts by their public keys; the private key is read from its own file
 * and is refused when it is readable by anyone but its owner. Host enrollment here is static
 * configuration: DEV-403's token lifecycle (`decideEnrollment`) has no Core endpoint or store yet,
 * so an operator enrolls a host by writing its public key into this file. That is a stand-in and
 * says so; the enrollment endpoint is persistence work.
 */
export const HOST_BRIDGE_CONFIG_ENV = 'SARA_PLUGIN_HOST_BRIDGE_CONFIG'

const ProjectKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
  .max(100)

const HostBridgeConfigSchema = z
  .object({
    command_key: z
      .object({
        key_id: z.string().min(1).max(200),
        private_key_path: z.string().min(1).max(4096),
      })
      .strict(),
    hosts: z
      .array(
        z
          .object({
            host_id: UuidSchema,
            project_key: ProjectKeySchema,
            key_id: z.string().min(1).max(200),
            public_key_base64: Ed25519PublicKeyBase64Schema,
          })
          .strict()
      )
      .min(1)
      .max(10),
  })
  .strict()

/** The Core process name `scripts/deploy/sara-deploy` pins for the dev-preview deployment. */
export const HOST_BRIDGE_CORE_PROCESS = 'sara-core-dev-preview'

/**
 * The relay runs only on the development deployment (dev-preview), and only when this process can
 * prove it is that deployment.
 *
 * `SARA_RUNTIME_ENVIRONMENT` alone cannot say so: the dev-preview Core (3041) and the Demo Core
 * (3011) both run with `dev` (measured on this host 2026-09-25). The gate therefore reads the
 * root-managed process identity from `config/runtimeEnvironment.ts` — the same source, and the same
 * rule for dev-preview, as `resolvePluginKeyDeployment` — and admits exactly
 * `SARA_RUNTIME_ENVIRONMENT=dev` AND `SARA_PROCESS_NAME=sara-core-dev-preview`, the pair
 * `sara-deploy` pins for dev-preview and nothing else produces. Everything else is refused:
 * production (`production` + `sara-core-dev`), Demo (`sara-core-demo*`), an unset or malformed
 * identity, and a local process that names no deployment. There is no `NODE_ENV` fallback; a local
 * development run sets both variables explicitly.
 *
 * Once #1240 lands this is `resolvePluginKeyDeployment() === 'dev-preview'`. Until #1240 also moves
 * the identity capture ahead of `dotenv/config` in `src/index.ts`, a process that carries neither
 * variable could have them filled from a `.env`; every managed deployment sets both in its process
 * environment, which dotenv does not override.
 */
export function hostBridgeAllowed(source?: Readonly<Record<string, string | undefined>>): boolean {
  try {
    const identity =
      source === undefined
        ? resolveRootManagedRuntimeEnvironment()
        : resolveRootManagedRuntimeEnvironment(source)
    return (
      identity.runtimeEnvironment === 'dev' &&
      identity.workerProcessName === HOST_BRIDGE_CORE_PROCESS
    )
  } catch {
    return false
  }
}

export class HostBridgeConfigurationError extends Error {
  override readonly name = 'HostBridgeConfigurationError'
}

/**
 * Reads a file through one descriptor, so the checked file is the read file: a regular file owned
 * by this process's user with none of `forbiddenModeBits` set.
 */
function readProtectedFile(path: string, forbiddenModeBits: number): Buffer {
  const descriptor = openSync(path, 'r')
  try {
    const stat = fstatSync(descriptor)
    const uid = process.getuid?.()
    if (
      !stat.isFile() ||
      (stat.mode & forbiddenModeBits) !== 0 ||
      (uid !== undefined && stat.uid !== uid)
    ) {
      throw new HostBridgeConfigurationError(
        forbiddenModeBits === 0o077
          ? 'The command signing key must be a regular file readable only by its owner.'
          : 'The host bridge configuration must be a regular file owned and writable only by its owner.'
      )
    }
    return readFileSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

export function loadHostBridgeRelay(configPath: string): HostBridgeRelay {
  if (!isAbsolute(configPath)) {
    throw new HostBridgeConfigurationError(`${HOST_BRIDGE_CONFIG_ENV} must be an absolute path.`)
  }
  let raw: unknown
  try {
    // The file is the host enrollment: whoever can write it can enroll a host key.
    raw = JSON.parse(readProtectedFile(configPath, 0o022).toString('utf8'))
  } catch (error) {
    if (error instanceof HostBridgeConfigurationError) throw error
    throw new HostBridgeConfigurationError('The host bridge configuration is not readable JSON.')
  }
  const parsed = HostBridgeConfigSchema.safeParse(raw)
  if (!parsed.success) {
    throw new HostBridgeConfigurationError('The host bridge configuration is invalid.')
  }
  const keyPath = parsed.data.command_key.private_key_path
  if (!isAbsolute(keyPath)) {
    throw new HostBridgeConfigurationError('command_key.private_key_path must be absolute.')
  }
  const privateKey = createPrivateKey(readProtectedFile(keyPath, 0o077))
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new HostBridgeConfigurationError('The command signing key must be Ed25519.')
  }
  const commandPublicKey = createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64')
  if (parsed.data.hosts.some((host) => host.public_key_base64 === commandPublicKey)) {
    throw new HostBridgeConfigurationError('A host must not be enrolled with the command key.')
  }
  return new HostBridgeRelay({
    commandKey: { keyId: parsed.data.command_key.key_id, privateKey },
    hosts: parsed.data.hosts.map((host) => ({
      hostId: host.host_id,
      projectKey: host.project_key,
      keyId: host.key_id,
      publicKeyBase64: host.public_key_base64,
    })),
  })
}

type Resolution =
  | { readonly state: 'ready'; readonly relay: HostBridgeRelay }
  | { readonly state: 'unconfigured' }
  | { readonly state: 'misconfigured'; readonly reason: string }

let cached: { readonly path: string; readonly resolution: Resolution } | null = null

/**
 * The process-wide relay, built once from configuration. The in-memory state lives in this one
 * instance, which is exactly why Core must run as a single process where this is enabled.
 */
export function resolveHostBridgeRelay(env: NodeJS.ProcessEnv = process.env): Resolution {
  const path = env[HOST_BRIDGE_CONFIG_ENV]?.trim() ?? ''
  if (cached !== null && cached.path === path) return cached.resolution
  let resolution: Resolution
  if (path.length === 0) resolution = { state: 'unconfigured' }
  else {
    try {
      resolution = { state: 'ready', relay: loadHostBridgeRelay(path) }
    } catch (error) {
      resolution = {
        state: 'misconfigured',
        reason:
          error instanceof HostBridgeConfigurationError
            ? error.message
            : 'The host bridge configuration could not be loaded.',
      }
    }
  }
  cached = { path, resolution }
  return resolution
}
