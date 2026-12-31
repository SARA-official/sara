import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  OutputRedactor,
  MAX_INLINE_PAYLOAD_BYTES,
  buildHostSigningPayload,
  canonicalizeBridgeJson,
  classifySpoolEnqueue,
  getCommandSignedBody,
  parseGitStatusBranchPorcelainV2,
  parseWorktreePorcelain,
  sha256CanonicalBridgeJson,
  transitionSpoolRecord,
  verifyAuthenticatedHostRequest,
  verifyCommandEnvelope,
  type CommandAuthorityPort,
  type CommandReservationPort,
  type HostReplayGuard,
  type SpoolRecord,
} from '@sara/dev-control/bridge'

const NOW = Date.parse('2026-08-14T12:00:00.000Z')
const HOST_ID = '24ed1aa4-3b98-43e2-931c-420b72b7c064'
const keys = generateKeyPairSync('ed25519')
const spki = keys.publicKey.export({ format: 'der', type: 'spki' })
const trustedKey = { keyId: 'fixture-key', publicKeyBase64: spki.subarray(-32).toString('base64') }
const parityFixture = JSON.parse(
  readFileSync(resolve(__dirname, '../fixtures/canonical-contract-parity.json'), 'utf8')
) as {
  source: unknown
  canonical: string
  sha256: string
  command_variants: string[]
  command_result_variants: string[]
  host_request_variants: string[]
  valid_timestamps: string[]
  invalid_timestamps: string[]
}

class MemoryHostReplay implements HostReplayGuard {
  readonly values = new Set<string>()
  async reserve(input: { hostId: string; keyId: string; nonce: string }) {
    const scoped = `${input.hostId}:${input.keyId}:${input.nonce}`
    if (this.values.has(scoped)) return 'replay' as const
    this.values.add(scoped)
    return 'accepted' as const
  }
}

class MemoryReservations implements CommandReservationPort {
  readonly commands = new Set<string>()
  readonly idempotency = new Map<string, string>()
  async reserveAtomically(input: Parameters<CommandReservationPort['reserveAtomically']>[0]) {
    const scope = `${input.hostId}:${input.keyId}:${input.projectKey}:${input.sessionKey ?? '-'}:${input.commandType}`
    const command = `${scope}:${input.commandId}`
    const idem = `${scope}:${input.idempotencyKey}`
    if (this.commands.has(command)) return 'replay' as const
    const existing = this.idempotency.get(idem)
    if (existing !== undefined && existing !== input.payloadSha256) return 'conflict' as const
    this.commands.add(command)
    if (existing === input.payloadSha256) return 'duplicate' as const
    this.idempotency.set(idem, input.payloadSha256)
    return 'accepted' as const
  }
}

class MemoryCommandAuthority implements CommandAuthorityPort {
  readonly calls: Parameters<CommandAuthorityPort['authorise']>[0][] = []

  constructor(
    private readonly decision:
      | { readonly outcome: 'authorised' }
      | { readonly outcome: 'refused'; readonly reason: string } = { outcome: 'authorised' }
  ) {}

  authorise(input: Parameters<CommandAuthorityPort['authorise']>[0]) {
    this.calls.push(input)
    return this.decision
  }
}

const signHostBody = (
  body: Record<string, unknown>,
  path: string,
  nonce = 'fixture-nonce-1234'
) => {
  const authBody = {
    protocol_version: 1,
    host_id: HOST_ID,
    method: 'POST',
    path,
    timestamp_unix_ms: NOW,
    nonce,
    body_sha256: sha256CanonicalBridgeJson(body),
    signature_algorithm: 'ed25519',
    key_id: trustedKey.keyId,
  }
  return {
    ...body,
    auth: {
      ...authBody,
      signature: sign(
        null,
        Buffer.from(buildHostSigningPayload(authBody)),
        keys.privateKey
      ).toString('base64'),
    },
  }
}

const heartbeat = () =>
  signHostBody(
    {
      message_type: 'heartbeat',
      host_id: HOST_ID,
      sent_at: new Date(NOW).toISOString(),
      status: 'ready',
      bridge_version: '1.0.0',
      build_sha256: 'a'.repeat(64),
      uptime_seconds: 30,
      active_projects: 1,
      active_sessions: 0,
      spool_depth: 0,
      last_inventory_at: null,
      clock_offset_ms: 0,
      error_summary: null,
    },
    '/bridge/v1/heartbeat'
  )

let commandCounter = 0
const uuids = [
  '7c407b6d-cf8a-425f-8637-c634588501db',
  'a1f78cc1-7842-465e-9e74-2bc5909580a1',
  'e5509c38-a66a-4d8c-871d-059229f7f3ea',
  'fd281f8f-bbfa-4644-bcb0-228af74109fe',
]
function signedCommand(overrides: Record<string, unknown> = {}) {
  const payload = overrides.payload ?? { engine: 'codex' }
  const base = {
    message_type: 'command',
    schema_version: 1,
    command_id: overrides.command_id ?? uuids[commandCounter++ % uuids.length],
    issued_at: new Date(NOW - 1_000).toISOString(),
    expires_at: new Date(NOW + 60_000).toISOString(),
    host_id: HOST_ID,
    project_key: 'sample-project',
    authority: 'operator',
    idempotency_key: 'idem-1',
    payload_sha256: sha256CanonicalBridgeJson(payload),
    signed_body_sha256: '0'.repeat(64),
    signature_algorithm: 'ed25519',
    key_id: trustedKey.keyId,
    signature: Buffer.alloc(64).toString('base64'),
    command_type: 'adapter.probe',
    session_key: null,
    ...overrides,
    payload,
  }
  const canonical = canonicalizeBridgeJson(getCommandSignedBody(base))
  return {
    ...base,
    signed_body_sha256: sha256CanonicalBridgeJson(getCommandSignedBody(base)),
    signature: sign(null, Buffer.from(canonical), keys.privateKey).toString('base64'),
  }
}

const commandContext = (
  reservations = new MemoryReservations(),
  commandAuthority = new MemoryCommandAuthority()
) => ({
  now: NOW,
  hostId: HOST_ID,
  projectKey: 'sample-project',
  key: trustedKey,
  commandAuthority,
  reservations,
})

describe('redaction', () => {
  it('redacts exact, Basic/Bearer/Cookie/provider secrets despite control splitting', () => {
    const redactor = new OutputRedactor(['supersecret'])
    const output = redactor.text(
      'Basic dXNlcjpwYXNz Cookie: sid=abc\nOPENAI_API_KEY=xyz super\u001b[31msecret'
    )
    expect(output).not.toMatch(/dXN|sid=|xyz|supersecret/u)
    expect(output.match(/\[REDACTED\]/gu)?.length).toBeGreaterThanOrEqual(2)
  })

  it('truncates on a valid UTF-8 boundary with the marker inside the byte cap', () => {
    const result = new OutputRedactor().text('😀'.repeat(20), 25)
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(25)
    expect(result.endsWith('[TRUNCATED]')).toBe(true)
    expect(result).not.toContain('�')
  })
})

describe('canonical authenticated host contract parity', () => {
  it('matches the frozen public-contract canonical byte fixture', () => {
    expect(canonicalizeBridgeJson(parityFixture.source)).toBe(parityFixture.canonical)
    expect(sha256CanonicalBridgeJson(parityFixture.source)).toBe(parityFixture.sha256)
    expect(parityFixture.host_request_variants).toEqual([
      'heartbeat',
      'event_batch',
      'reconciliation_request',
      'command_result',
    ])
  })

  it('accepts the canonical heartbeat and rejects missing/extra auth and body fields', async () => {
    const replay = new MemoryHostReplay()
    await expect(
      verifyAuthenticatedHostRequest(heartbeat(), { now: NOW, key: trustedKey, replay })
    ).resolves.toEqual({ ok: true })
    const extraAuth = heartbeat()
    ;(extraAuth.auth as Record<string, unknown>).extra = true
    await expect(
      verifyAuthenticatedHostRequest(extraAuth, { now: NOW, key: trustedKey, replay })
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })
    const missing = heartbeat() as Record<string, unknown>
    delete missing.spool_depth
    await expect(
      verifyAuthenticatedHostRequest(missing, { now: NOW, key: trustedKey, replay })
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })
    const impossibleDateBody = {
      ...heartbeat(),
      sent_at: parityFixture.invalid_timestamps[0],
    } as Record<string, unknown>
    delete impossibleDateBody.auth
    await expect(
      verifyAuthenticatedHostRequest(
        signHostBody(impossibleDateBody, '/bridge/v1/heartbeat', 'impossible-date-1'),
        { now: NOW, key: trustedKey, replay: new MemoryHostReplay() }
      )
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })
  })

  it('matches the public TimestampSchema across representative precision and offset forms', async () => {
    const values = [...parityFixture.valid_timestamps, ...parityFixture.invalid_timestamps]
    for (const [index, value] of values.entries()) {
      const body = { ...heartbeat(), sent_at: value } as Record<string, unknown>
      delete body.auth
      const result = await verifyAuthenticatedHostRequest(
        signHostBody(body, '/bridge/v1/heartbeat', `timestamp-parity-${index}`),
        { now: NOW, key: trustedKey, replay: new MemoryHostReplay() }
      )
      expect(result.ok, value).toBe(parityFixture.valid_timestamps.includes(value))
    }

    const minutePrecision = signedCommand({
      issued_at: '2026-08-14T11:59Z',
      expires_at: '2026-08-14T12:01Z',
      idempotency_key: 'minute-precision',
    })
    await expect(verifyCommandEnvelope(minutePrecision, commandContext())).resolves.toEqual({
      ok: true,
      disposition: 'execute',
    })
  })

  it('enforces event producer host, sequence uniqueness, and event JSON constraints', async () => {
    const event = {
      schema_version: 1,
      event_id: 'event-identifier-0001',
      event_type: 'session.changed.v1',
      occurred_at: new Date(NOW).toISOString(),
      producer: { host_id: HOST_ID, producer_id: 'fixture', sequence: 1, bridge_version: '1.0.0' },
      project_key: 'sample-project',
      correlation_id: 'correlation',
      data: { ok: true },
    }
    const body = {
      message_type: 'event_batch',
      batch_id: 'b7a49545-e461-43b1-a459-44d6f954dd67',
      host_id: HOST_ID,
      sent_at: new Date(NOW).toISOString(),
      events: [
        event,
        {
          ...event,
          event_id: 'event-identifier-0002',
          producer: { ...event.producer, sequence: 2 },
        },
      ],
    }
    await expect(
      verifyAuthenticatedHostRequest(signHostBody(body, '/bridge/v1/events'), {
        now: NOW,
        key: trustedKey,
        replay: new MemoryHostReplay(),
      })
    ).resolves.toEqual({ ok: true })

    const zeroSequence = structuredClone(body)
    zeroSequence.events[0]!.producer.sequence = 0
    await expect(
      verifyAuthenticatedHostRequest(signHostBody(zeroSequence, '/bridge/v1/events'), {
        now: NOW,
        key: trustedKey,
        replay: new MemoryHostReplay(),
      })
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })

    const bad = structuredClone(body)
    bad.events[1]!.producer.host_id = 'a67db5b6-65cb-42db-9714-ee0a76aa30ab'
    await expect(
      verifyAuthenticatedHostRequest(signHostBody(bad, '/bridge/v1/events'), {
        now: NOW,
        key: trustedKey,
        replay: new MemoryHostReplay(),
      })
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })
    const duplicateSequence = structuredClone(body)
    duplicateSequence.events[1]!.producer.sequence = 1
    await expect(
      verifyAuthenticatedHostRequest(signHostBody(duplicateSequence, '/bridge/v1/events'), {
        now: NOW,
        key: trustedKey,
        replay: new MemoryHostReplay(),
      })
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })
  })

  it('accepts canonical reconciliation and command-result variants', async () => {
    const reconciliation = signHostBody(
      {
        message_type: 'reconciliation_request',
        reconciliation_id: '498d3329-406a-4dfd-9460-1802a913606b',
        host_id: HOST_ID,
        requested_at: new Date(NOW).toISOString(),
        last_acknowledged_sequence: 4,
        next_local_sequence: 5,
        pending_event_ids: ['event-identifier-0001'],
        last_completed_command_id: null,
      },
      '/bridge/v1/reconcile',
      'fixture-reconcile-1'
    )
    await expect(
      verifyAuthenticatedHostRequest(reconciliation, {
        now: NOW,
        key: trustedKey,
        replay: new MemoryHostReplay(),
      })
    ).resolves.toEqual({ ok: true })

    const initialReconciliation = signHostBody(
      {
        message_type: 'reconciliation_request',
        reconciliation_id: '498d3329-406a-4dfd-9460-1802a913606c',
        host_id: HOST_ID,
        requested_at: new Date(NOW).toISOString(),
        last_acknowledged_sequence: 0,
        next_local_sequence: 1,
        pending_event_ids: [],
        last_completed_command_id: null,
      },
      '/bridge/v1/reconcile',
      'fixture-reconcile-initial'
    )
    await expect(
      verifyAuthenticatedHostRequest(initialReconciliation, {
        now: NOW,
        key: trustedKey,
        replay: new MemoryHostReplay(),
      })
    ).resolves.toEqual({ ok: true })
    const resultBase = {
      message_type: 'command_result',
      host_id: HOST_ID,
      command_id: uuids[0],
      command_payload_sha256: 'a'.repeat(64),
      idempotency_key: 'idem-1',
      received_at: new Date(NOW).toISOString(),
      updated_at: new Date(NOW).toISOString(),
    }
    const variants = [
      { ...resultBase, status: 'accepted', progress: null },
      { ...resultBase, status: 'running', progress: 0.5 },
      {
        ...resultBase,
        status: 'succeeded',
        result: { ok: true },
        result_sha256: sha256CanonicalBridgeJson({ ok: true }),
        completed_at: new Date(NOW).toISOString(),
      },
      {
        ...resultBase,
        status: 'failed',
        error: { code: 'FAILED', message: 'fixture', retryable: false },
        completed_at: new Date(NOW).toISOString(),
      },
      {
        ...resultBase,
        status: 'rejected',
        error: { code: 'REJECTED', message: 'fixture', retryable: false },
        completed_at: new Date(NOW).toISOString(),
      },
      {
        ...resultBase,
        status: 'expired',
        error: { code: 'EXPIRED', message: 'fixture', retryable: false },
        completed_at: new Date(NOW).toISOString(),
      },
    ]
    expect(variants.map(({ status }) => status)).toEqual(parityFixture.command_result_variants)
    for (const [index, body] of variants.entries()) {
      await expect(
        verifyAuthenticatedHostRequest(
          signHostBody(body, '/bridge/v1/commands/result', `fixture-result-000${index}`),
          { now: NOW, key: trustedKey, replay: new MemoryHostReplay() }
        )
      ).resolves.toEqual({ ok: true })
    }
  })
})

describe('canonical signed commands', () => {
  it('executes a valid signed command only after the authority port accepts it', async () => {
    const commandAuthority = new MemoryCommandAuthority()
    const command = signedCommand({ idempotency_key: 'authorised-command' })

    await expect(
      verifyCommandEnvelope(command, commandContext(new MemoryReservations(), commandAuthority))
    ).resolves.toEqual({ ok: true, disposition: 'execute' })
    expect(commandAuthority.calls).toEqual([
      {
        commandType: 'adapter.probe',
        payload: { engine: 'codex' },
        signedAuthority: 'operator',
        issuedAtMs: NOW - 1_000,
        expiresAtMs: NOW + 60_000,
        nowMs: NOW,
      },
    ])
  })

  it.each(['UNKNOWN_COMMAND', 'CAPABILITY_MISSING'])(
    'refuses the %s authority decision without reserving the command or idempotency key',
    async (reason) => {
      const reservations = new MemoryReservations()
      const commandAuthority = new MemoryCommandAuthority({ outcome: 'refused', reason })
      const command = signedCommand({ idempotency_key: `refused-${reason}` })

      await expect(
        verifyCommandEnvelope(command, commandContext(reservations, commandAuthority))
      ).resolves.toEqual({ ok: false, reason: 'AUTHORITY_REFUSED' })
      expect(commandAuthority.calls).toHaveLength(1)
      expect(reservations.commands.size).toBe(0)
      expect(reservations.idempotency.size).toBe(0)
    }
  )

  it('accepts every canonical command variant at the adapter parity boundary', async () => {
    const variants: Array<{
      type: string
      session: string | null
      payload: Record<string, unknown>
    }> = [
      { type: 'inventory.refresh', session: null, payload: { scope: 'all' } },
      { type: 'adapter.probe', session: null, payload: { engine: 'codex' } },
      {
        type: 'session.start',
        session: null,
        payload: {
          engine: 'codex',
          workspace_key: 'workspace',
          worktree_key: 'worktree',
          objective: 'test',
          mode: 'headless',
          profile_key: 'default',
          claims: [],
        },
      },
      {
        type: 'session.message',
        session: 'session-1',
        payload: {
          message_type: 'instruction',
          body: 'hello',
          structured_payload: {},
          requires_ack: true,
        },
      },
      { type: 'session.pause', session: 'session-1', payload: { reason: 'pause', grace_ms: 0 } },
      { type: 'session.resume', session: 'session-1', payload: { reason: 'resume', grace_ms: 0 } },
      { type: 'session.stop', session: 'session-1', payload: { reason: 'stop', grace_ms: 100 } },
      { type: 'session.snapshot', session: 'session-1', payload: { reason: 'snapshot' } },
      {
        type: 'artifact.collect',
        session: null,
        payload: {
          artifact_type: 'handoff',
          canonical_root: 'project_worktree',
          limits: { max_bytes: 1024 },
          redaction_profile: 'default',
        },
      },
      {
        type: 'handoff.request',
        session: 'session-1',
        payload: { format: 'json', max_bytes: 1024 },
      },
    ]
    expect(variants.map(({ type }) => type)).toEqual(parityFixture.command_variants)
    for (const [index, variant] of variants.entries()) {
      const command = signedCommand({
        command_type: variant.type,
        session_key: variant.session,
        payload: variant.payload,
        idempotency_key: `variant-${index}`,
      })
      await expect(
        verifyCommandEnvelope(command, { ...commandContext(), sessionKey: variant.session })
      ).resolves.toEqual({ ok: true, disposition: 'execute' })
    }
  })

  it('enforces replay and atomically scoped idempotency without burning conflicts', async () => {
    const reservations = new MemoryReservations(),
      context = commandContext(reservations)
    const first = signedCommand({ command_id: uuids[0] })
    const invalidSignature = {
      ...first,
      signature: `${String(first.signature).startsWith('A') ? 'B' : 'A'}${String(first.signature).slice(1)}`,
    }
    await expect(verifyCommandEnvelope(invalidSignature, context)).resolves.toEqual({
      ok: false,
      reason: 'INVALID_SIGNATURE',
    })
    expect(reservations.commands.size).toBe(0)
    await expect(verifyCommandEnvelope(first, context)).resolves.toEqual({
      ok: true,
      disposition: 'execute',
    })
    await expect(verifyCommandEnvelope(first, context)).resolves.toEqual({
      ok: false,
      reason: 'REPLAY',
    })
    const duplicate = signedCommand({ command_id: uuids[1] })
    await expect(verifyCommandEnvelope(duplicate, context)).resolves.toEqual({
      ok: true,
      disposition: 'duplicate',
    })
    const conflict = signedCommand({ command_id: uuids[2], payload: { engine: 'claude_code' } })
    await expect(verifyCommandEnvelope(conflict, context)).resolves.toEqual({
      ok: false,
      reason: 'IDEMPOTENCY_CONFLICT',
    })
    const corrected = signedCommand({ command_id: uuids[2] })
    await expect(verifyCommandEnvelope(corrected, context)).resolves.toEqual({
      ok: true,
      disposition: 'duplicate',
    })
  })

  /**
   * DEV-505's exit proofs: expiry and the wrong-host half of "authority". `authoriseCommand`'s own
   * lifetime rules are proved beside it in `apps/core/src/plugins/runner-host/typed-commands.test.ts`;
   * this is the envelope's own clock and scope check, which runs whether or not a catalogue is
   * composed in front of it.
   */
  it('refuses a command signed for a window that has not opened yet or has already closed', async () => {
    const command = signedCommand({ idempotency_key: 'expiry-check' })
    // issued_at is NOW - 1_000; one millisecond before it is still outside the window.
    await expect(
      verifyCommandEnvelope(command, { ...commandContext(), now: NOW - 1_001 })
    ).resolves.toEqual({ ok: false, reason: 'EXPIRED' })
    // expires_at is NOW + 60_000, and the window is exclusive at its close.
    await expect(
      verifyCommandEnvelope(command, { ...commandContext(), now: NOW + 60_000 })
    ).resolves.toEqual({ ok: false, reason: 'EXPIRED' })
    await expect(
      verifyCommandEnvelope(command, { ...commandContext(), now: NOW + 59_999 })
    ).resolves.toEqual({ ok: true, disposition: 'execute' })
  })

  it('refuses a command signed with a key_id this host does not hold as its trusted command key', async () => {
    const command = signedCommand({ idempotency_key: 'key-mismatch' })
    await expect(
      verifyCommandEnvelope(command, {
        ...commandContext(),
        key: { ...trustedKey, keyId: 'a-key-this-host-never-enrolled' },
      })
    ).resolves.toEqual({ ok: false, reason: 'KEY_MISMATCH' })
  })

  it.each([
    ['a different host', { host_id: uuids[3] }, {}],
    ['a different project', { project_key: 'someone-elses-project' }, {}],
    // adapter.probe's own schema requires session_key: null, so the session-scope case is signed
    // as session.message (which requires a session) and mismatched against the verifier's context
    // instead, rather than against the envelope's own command_type rules.
    [
      'a session this envelope was not addressed to',
      {
        command_type: 'session.message',
        session_key: 'session-the-envelope-names',
        payload: {
          message_type: 'instruction',
          body: 'hello',
          structured_payload: {},
          requires_ack: true,
        },
      },
      { sessionKey: 'session-the-context-expects' },
    ],
  ])(
    'refuses an otherwise-valid signed command scoped to %s',
    async (
      _label,
      overrides: Record<string, unknown>,
      contextOverrides: Record<string, unknown>
    ) => {
      const command = signedCommand({ idempotency_key: `scope-mismatch-${_label}`, ...overrides })
      // The envelope is genuinely signed by the trusted key for this command_id; only its
      // host/project/session claim disagrees with what this bridge instance is addressed to.
      await expect(
        verifyCommandEnvelope(command, { ...commandContext(), ...contextOverrides })
      ).resolves.toEqual({ ok: false, reason: 'SCOPE_MISMATCH' })
    }
  )

  it('rejects 20,001-char objectives, payloads over 128KiB, extra/missing fields, Infinity and cycles without throwing', async () => {
    const startBase = {
      command_type: 'session.start',
      payload: {
        engine: 'codex',
        workspace_key: 'workspace',
        worktree_key: 'worktree',
        objective: 'x'.repeat(20_001),
        mode: 'headless',
        profile_key: 'default',
        claims: [],
      },
    }
    await expect(
      verifyCommandEnvelope(signedCommand(startBase), commandContext())
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })
    await expect(
      verifyCommandEnvelope(
        signedCommand({
          command_type: 'session.message',
          session_key: 'session-1',
          payload: {
            message_type: 'instruction',
            body: 'hello',
            structured_payload: { padding: 'x'.repeat(128 * 1024) },
            requires_ack: true,
          },
        }),
        { ...commandContext(), sessionKey: 'session-1' }
      )
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })
    const extra = { ...signedCommand(), extra: true }
    const missing = { ...signedCommand() } as Record<string, unknown>
    delete missing.authority
    await expect(verifyCommandEnvelope(extra, commandContext())).resolves.toEqual({
      ok: false,
      reason: 'INVALID_ENVELOPE',
    })
    await expect(verifyCommandEnvelope(missing, commandContext())).resolves.toEqual({
      ok: false,
      reason: 'INVALID_ENVELOPE',
    })
    const infinity = signedCommand()
    ;(infinity.payload as Record<string, unknown>).engine = Infinity
    await expect(verifyCommandEnvelope(infinity, commandContext())).resolves.toEqual({
      ok: false,
      reason: 'INVALID_ENVELOPE',
    })
    const cycle = signedCommand()
    ;(cycle.payload as Record<string, unknown>).cycle = cycle.payload
    await expect(verifyCommandEnvelope(cycle, commandContext())).resolves.toEqual({
      ok: false,
      reason: 'INVALID_ENVELOPE',
    })
  })

  it('accepts canonical inclusive limits and rejects the next value', async () => {
    const atObjectiveLimit = signedCommand({
      command_type: 'session.start',
      payload: {
        engine: 'codex',
        workspace_key: 'w',
        worktree_key: 't',
        objective: 'x'.repeat(20_000),
        mode: 'headless',
        profile_key: 'default',
        claims: Array.from({ length: 100 }, () => 'c'.repeat(300)),
      },
      idempotency_key: 'objective-limit',
    })
    await expect(verifyCommandEnvelope(atObjectiveLimit, commandContext())).resolves.toEqual({
      ok: true,
      disposition: 'execute',
    })
    const tooManyClaims = signedCommand({
      command_type: 'session.start',
      payload: {
        engine: 'codex',
        workspace_key: 'w',
        worktree_key: 't',
        objective: 'x',
        mode: 'headless',
        profile_key: 'default',
        claims: Array.from({ length: 101 }, () => 'claim'),
      },
    })
    await expect(verifyCommandEnvelope(tooManyClaims, commandContext())).resolves.toEqual({
      ok: false,
      reason: 'INVALID_ENVELOPE',
    })

    const basePayload = {
      message_type: 'instruction',
      body: 'hello',
      structured_payload: { padding: '' },
      requires_ack: true,
    }
    const padding =
      MAX_INLINE_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(basePayload), 'utf8')
    const atByteLimit = { ...basePayload, structured_payload: { padding: 'x'.repeat(padding) } }
    expect(Buffer.byteLength(JSON.stringify(atByteLimit), 'utf8')).toBe(MAX_INLINE_PAYLOAD_BYTES)
    await expect(
      verifyCommandEnvelope(
        signedCommand({
          command_type: 'session.message',
          session_key: 'session-1',
          payload: atByteLimit,
          idempotency_key: 'byte-limit',
        }),
        { ...commandContext(), sessionKey: 'session-1' }
      )
    ).resolves.toEqual({ ok: true, disposition: 'execute' })
    const overByteLimit = {
      ...basePayload,
      structured_payload: { padding: 'x'.repeat(padding + 1) },
    }
    await expect(
      verifyCommandEnvelope(
        signedCommand({
          command_type: 'session.message',
          session_key: 'session-1',
          payload: overByteLimit,
        }),
        { ...commandContext(), sessionKey: 'session-1' }
      )
    ).resolves.toEqual({ ok: false, reason: 'INVALID_ENVELOPE' })
  })
})

describe('fenced durable spool state', () => {
  it('rejects early claims, expired leases and stale fencing tokens', () => {
    const initial: SpoolRecord<{ event: string }> = {
      id: 'event-1',
      idempotencyKey: 'idem-1',
      payloadSha256: 'a'.repeat(64),
      payload: { event: 'changed' },
      state: 'pending',
      attempts: 0,
      availableAt: 10,
      leaseId: null,
      leaseExpiresAt: null,
      fencingToken: 0,
      failureCode: null,
    }
    expect(() =>
      transitionSpoolRecord(initial, {
        type: 'claim',
        now: 9,
        leaseId: 'early',
        leaseExpiresAt: 20,
      })
    ).toThrow()
    expect(() =>
      transitionSpoolRecord(initial, {
        type: 'claim',
        now: Number.POSITIVE_INFINITY,
        leaseId: 'invalid-time',
        leaseExpiresAt: Number.POSITIVE_INFINITY,
      })
    ).toThrow()
    const claimed = transitionSpoolRecord(initial, {
      type: 'claim',
      now: 10,
      leaseId: 'lease-1',
      leaseExpiresAt: 20,
    })
    expect(claimed.fencingToken).toBe(1)
    expect(() =>
      transitionSpoolRecord(claimed, {
        type: 'acknowledge',
        now: 20,
        leaseId: 'lease-1',
        fencingToken: 1,
      })
    ).toThrow()
    expect(() =>
      transitionSpoolRecord(claimed, {
        type: 'retry',
        now: 15,
        leaseId: 'lease-1',
        fencingToken: 0,
        availableAt: 30,
        failureCode: 'TEMP',
      })
    ).toThrow()
    expect(
      transitionSpoolRecord(claimed, {
        type: 'dead_letter',
        now: 15,
        leaseId: 'lease-1',
        fencingToken: 1,
        failureCode: 'PERMANENT',
      }).state
    ).toBe('dead_letter')
    const retried = transitionSpoolRecord(claimed, {
      type: 'retry',
      now: 15,
      leaseId: 'lease-1',
      fencingToken: 1,
      availableAt: 30,
      failureCode: 'TEMP',
    })
    const reclaimed = transitionSpoolRecord(retried, {
      type: 'claim',
      now: 30,
      leaseId: 'lease-2',
      leaseExpiresAt: 40,
    })
    expect(
      transitionSpoolRecord(reclaimed, {
        type: 'acknowledge',
        now: 39,
        leaseId: 'lease-2',
        fencingToken: 2,
      }).state
    ).toBe('acknowledged')
    expect(classifySpoolEnqueue(undefined, initial)).toBe('created')
    expect(classifySpoolEnqueue(initial, initial)).toBe('duplicate')
    expect(classifySpoolEnqueue(initial, { ...initial, payloadSha256: 'b'.repeat(64) })).toBe(
      'idempotency_conflict'
    )
  })

  it('rejects corrupt durable fields and counter overflow on every transition', () => {
    const pending: SpoolRecord<{ event: string }> = {
      id: 'event-1',
      idempotencyKey: 'idem-1',
      payloadSha256: 'a'.repeat(64),
      payload: { event: 'changed' },
      state: 'pending',
      attempts: 0,
      availableAt: 10,
      leaseId: null,
      leaseExpiresAt: null,
      fencingToken: 0,
      failureCode: null,
    }
    const claim = { type: 'claim', now: 10, leaseId: 'lease-1', leaseExpiresAt: 20 } as const
    for (const corrupt of [
      { ...pending, id: '' },
      { ...pending, idempotencyKey: '' },
      { ...pending, payloadSha256: 'not-a-digest' },
      { ...pending, attempts: Number.NaN },
      { ...pending, availableAt: Number.POSITIVE_INFINITY },
      { ...pending, fencingToken: -1 },
      { ...pending, leaseId: 'unexpected' },
      { ...pending, failureCode: '' },
    ]) {
      expect(() => transitionSpoolRecord(corrupt, claim)).toThrow()
    }
    for (const exhausted of [
      { ...pending, attempts: Number.MAX_SAFE_INTEGER },
      { ...pending, fencingToken: Number.MAX_SAFE_INTEGER },
    ]) {
      expect(() => transitionSpoolRecord(exhausted, claim)).toThrow()
    }

    const inFlight = transitionSpoolRecord(pending, claim)
    const transitions = [
      { type: 'acknowledge', now: 15, leaseId: 'lease-1', fencingToken: 1 },
      {
        type: 'retry',
        now: 15,
        leaseId: 'lease-1',
        fencingToken: 1,
        availableAt: 30,
        failureCode: 'TEMP',
      },
      {
        type: 'dead_letter',
        now: 15,
        leaseId: 'lease-1',
        fencingToken: 1,
        failureCode: 'PERMANENT',
      },
      { type: 'release_expired', now: 20 },
    ] as const
    for (const leaseExpiresAt of [Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const transition of transitions) {
        expect(() => transitionSpoolRecord({ ...inFlight, leaseExpiresAt }, transition)).toThrow()
      }
    }
  })
})

describe('strict Git metadata parsers', () => {
  it('parses NUL-delimited Unicode/spaced paths, reasons, detached and multiple worktrees', () => {
    const parsed = parseWorktreePorcelain(
      'worktree /srv/Project ü\0HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0branch refs/heads/main\0locked maintenance window\0\0' +
        'worktree /srv/detached work\0HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\0detached\0prunable stale metadata\0\0'
    )
    expect(parsed).toEqual([
      {
        path: '/srv/Project ü',
        head: 'a'.repeat(40),
        branch: 'refs/heads/main',
        bare: false,
        detached: false,
        lockedReason: 'maintenance window',
        prunableReason: null,
      },
      {
        path: '/srv/detached work',
        head: 'b'.repeat(40),
        branch: null,
        bare: false,
        detached: true,
        lockedReason: null,
        prunableReason: 'stale metadata',
      },
    ])
    expect(() => parseWorktreePorcelain('worktree /srv/repo\nHEAD aaa\n')).toThrow('NUL-delimited')
    expect(() => parseWorktreePorcelain('worktree /srv/repo\0HEAD aaa\0')).toThrow('Invalid HEAD')
  })

  it('parses NUL-delimited status branch headers and rejects duplicates and overflow', () => {
    expect(
      parseGitStatusBranchPorcelainV2(
        '# branch.oid aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0# branch.head feature/ü\0# branch.upstream origin/feature/ü\0# branch.ab +2 -3\0'
      )
    ).toEqual({
      oid: 'a'.repeat(40),
      head: 'feature/ü',
      upstream: 'origin/feature/ü',
      ahead: 2,
      behind: 3,
    })
    expect(() =>
      parseGitStatusBranchPorcelainV2(
        '# branch.oid aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0# branch.oid bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\0'
      )
    ).toThrow('Duplicate')
    expect(() => parseGitStatusBranchPorcelainV2('# branch.ab +99999999999999999999 -0\0')).toThrow(
      'overflow'
    )
  })
})
