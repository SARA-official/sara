import { chmodSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'

import { Client } from 'pg'

function requiredArgument(index: number, name: string): string {
  const value = process.argv[index]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function markReady(markerPath: string, value: Record<string, unknown>): void {
  writeFileSync(markerPath, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(markerPath, 0o600)
}

async function authenticationHang(markerPath: string, proofId: string): Promise<never> {
  process.title = `sara-test-auth-hang-${proofId}`
  const server = createServer((socket) => {
    socket.once('data', (startupPacket) => {
      markReady(markerPath, {
        proof_id: proofId,
        state: 'postgres_startup_received_without_authentication_response',
        startup_packet_bytes: startupPacket.length,
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('authentication-hang listener did not expose a TCP port')
  }

  const client = new Client({
    host: '127.0.0.1',
    port: address.port,
    database: 'sara_auth_hang',
    user: 'sara_auth_hang',
    password: 'synthetic-auth-hang-password',
    ssl: false,
    connectionTimeoutMillis: 0,
  })
  await client.connect()
  throw new Error('authentication-hang client unexpectedly authenticated')
}

async function interruptible(markerPath: string, proofId: string): Promise<never> {
  process.title = `sara-test-interruptible-${proofId}`
  markReady(markerPath, { proof_id: proofId, state: 'waiting_for_external_interrupt' })
  setInterval(() => undefined, 60_000)
  return new Promise<never>(() => undefined)
}

async function main(): Promise<never> {
  const mode = requiredArgument(2, 'mode')
  const markerPath = requiredArgument(3, 'marker path')
  const proofId = requiredArgument(4, 'proof id')
  if (!/^[a-f0-9]{16}$/.test(proofId)) throw new Error('proof id is invalid')
  if (mode === 'authentication-hang') return authenticationHang(markerPath, proofId)
  if (mode === 'interruptible') return interruptible(markerPath, proofId)
  throw new Error('mode must be authentication-hang or interruptible')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'cleanup proof client failed')
  process.exitCode = 1
})
