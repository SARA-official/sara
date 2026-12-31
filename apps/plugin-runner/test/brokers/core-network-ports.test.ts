import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// PLG-L04: Core's real DNS port, pinned-HTTPS executor and `sites` allowlist, composed under this
// package's broker router so the runner network policy runs in front of them exactly as in a run.
// The file lives outside this package's rootDir, so tsconfig.json excludes this test from the
// package typecheck; vitest runs it.
import {
  createDnsResolutionPort,
  createPinnedHttpsExecutor,
  withSiteAllowlist,
  type NetworkBrokerPorts,
} from '../../../core/src/plugins/runner-host/network-ports'
import { createCapabilityBrokerRouter } from '../../src/brokers/router'
import {
  BrokerIndeterminateExecutionError,
  createBrokerInvocationContext,
  type BrokerPorts,
} from '../../src/brokers/types'
import { contextInput, createPorts, request } from './helpers'

/**
 * Everything is local: a TLS server on 127.0.0.1 with a throwaway certificate, and a fake resolver
 * (`*.example.test` never resolves for real). The server's connection counter is the proof that a
 * refused request never connected.
 */

const FAKE_DNS: Readonly<Record<string, readonly string[]>> = {
  'loopback.example.test': ['127.0.0.1'],
  'ten.example.test': ['10.1.2.3'],
  'oneseventwo.example.test': ['172.16.5.5'],
  'oneninetwo.example.test': ['192.168.1.1'],
  'meta.example.test': ['169.254.169.254'],
  'v6loopback.example.test': ['::1'],
  'mixed.example.test': ['93.184.216.34', '10.0.0.1'],
  'public.example.test': ['93.184.216.34'],
}

const fetchRequest = (url: string) =>
  request('network.fetch.v1', { url, method: 'GET', max_response_bytes: 1024 })

describe('Core network ports under the runner network policy (local TLS, no internet)', () => {
  let dir: string
  let server: Server
  let port: number
  let ca: Buffer
  let connections = 0
  let resolved: string[] = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plg-l04-e2e-'))
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=public.example.test',
        '-addext',
        'subjectAltName=DNS:public.example.test',
        '-keyout',
        join(dir, 'k.pem'),
        '-out',
        join(dir, 'c.pem'),
      ],
      { stdio: 'ignore' }
    )
    ca = readFileSync(join(dir, 'c.pem'))
    server = createServer({ key: readFileSync(join(dir, 'k.pem')), cert: ca }, (_req, res) =>
      res.end('reached')
    )
    server.on('secureConnection', () => {
      connections += 1
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
    rmSync(dir, { recursive: true, force: true })
  })

  const corePorts = (sites: readonly string[], network?: BrokerPorts['network']) => {
    resolved = []
    const inner: NetworkBrokerPorts = {
      dns: createDnsResolutionPort(async (hostname) => {
        resolved.push(hostname)
        const answer = FAKE_DNS[hostname]
        if (answer === undefined) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
        return answer.map((address) => ({ address }))
      }),
      network: network ?? createPinnedHttpsExecutor({ port, ca }),
    }
    return withSiteAllowlist(inner, sites)
  }

  const route = async (url: string, ports: NetworkBrokerPorts) => {
    const context = createBrokerInvocationContext(contextInput())
    const base = createPorts(contextInput())
    try {
      return await createCapabilityBrokerRouter({ ...base.ports, ...ports }).route(
        fetchRequest(url),
        context
      )
    } catch (error) {
      return { thrown: error }
    }
  }

  it('refuses local, private, metadata, IP-literal, non-443 and http destinations before connecting', async () => {
    // Every host is ALSO on the allowlist, so the refusal below is the runner policy's, not `sites`.
    const sites = [
      'example.test',
      'localhost',
      'internal',
      'metadata.google.internal',
      'instance-data',
    ]
    const cases: readonly [url: string, reachesDns: boolean][] = [
      ['https://localhost/x', false],
      ['https://127.0.0.1/x', false],
      ['https://[::1]/x', false],
      ['https://10.0.0.1/x', false],
      ['https://172.16.0.1/x', false],
      ['https://192.168.0.1/x', false],
      ['https://169.254.169.254/latest/meta-data/', false],
      ['https://metadata.google.internal/computeMetadata/v1/', false],
      ['https://instance-data/latest/', false],
      ['https://public.example.test:8443/x', false],
      ['http://public.example.test/x', false],
      ['https://loopback.example.test/x', true],
      ['https://ten.example.test/x', true],
      ['https://oneseventwo.example.test/x', true],
      ['https://oneninetwo.example.test/x', true],
      ['https://meta.example.test/x', true],
      ['https://v6loopback.example.test/x', true],
      ['https://mixed.example.test/x', true],
    ]
    for (const [url, reachesDns] of cases) {
      const outcome = await route(url, corePorts(sites))
      expect(outcome, url).toMatchObject({ response: { ok: false } })
      expect(resolved.length > 0, url).toBe(reachesDns)
    }
    expect(connections).toBe(0)
  })

  it('refuses a host that is not on the sites list before resolving or connecting', async () => {
    const outcome = await route('https://public.example.test/x', corePorts(['other.test']))
    expect(outcome).toMatchObject({ response: { ok: false } })
    expect(resolved).toEqual([])
    expect(connections).toBe(0)
  })

  it('refuses a redirect to an unlisted host before resolving the next hop', async () => {
    const hops: string[] = []
    const redirecting: BrokerPorts['network'] = {
      execute: async (input) => {
        hops.push(input.url)
        return {
          kind: 'redirect',
          connectedAddress: input.address,
          status: 302,
          location: 'https://evil.test/steal',
        }
      },
    }
    const outcome = await route(
      'https://public.example.test/x',
      corePorts(['example.test'], redirecting)
    )
    expect(outcome).toMatchObject({ response: { ok: false } })
    expect(hops).toEqual(['https://public.example.test/x'])
    expect(resolved).toEqual(['public.example.test'])
  })

  it('refuses a rebound connection whose peer is not the pinned address', async () => {
    // DNS pins 93.184.216.34; the "network" lands on 127.0.0.1 instead (the rebinding shape). The
    // real executor reports the socket's peer, and the runner refuses the mismatch.
    const real = createPinnedHttpsExecutor({ port, ca })
    const rebound: BrokerPorts['network'] = {
      execute: (input) => real.execute({ ...input, address: '127.0.0.1' }),
    }
    const before = connections
    const outcome = await route(
      'https://public.example.test/x',
      corePorts(['example.test'], rebound)
    )
    expect(outcome).toMatchObject({ thrown: expect.any(BrokerIndeterminateExecutionError) })
    expect(connections).toBe(before + 1)
  })
})
