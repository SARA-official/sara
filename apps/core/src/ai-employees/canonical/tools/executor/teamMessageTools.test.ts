import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { executeCanonicalAgentTool } from '.'

const runtime = {
  sessionId: '10000000-0000-4000-8000-000000000004',
  runId: '10000000-0000-4000-8000-000000000005',
  stepId: '10000000-0000-4000-8000-000000000006',
  toolCallId: 'tool-call-1',
  expectedSessionVersion: 7,
  runLeaseOwner: 'worker-1',
  runLeaseGeneration: 3,
  activeHatId: '10000000-0000-4000-8000-000000000007',
}

const payload = {
  recipient_employee_id: '10000000-0000-4000-8000-000000000003',
  reply_to_message_id: null,
  related_object_ref: null,
  kind: 'question',
  subject: 'Need a source check',
  body: 'Can you verify the attached evidence?',
  expects_reply: true,
  priority: 'normal',
  evidence_refs: [],
  artifact_refs: [],
}

describe('team_message_send thin CoreEngine adapter', () => {
  it('contains no native persistence, wait, event, or scheduling bypass', () => {
    const source = readFileSync(join(__dirname, 'teamMessageTools.ts'), 'utf8')

    expect(source).toContain('coreEngineMailboxAuthority.execute')
    expect(source).not.toMatch(
      /insertInto|updateTable|deleteFrom|getDatabase|WaitRequestService|emitRuntimeEvent|enqueue/
    )
  })

  it('is wired to the real persistence port, not the historical P16 hard-coded fail-closed guard', () => {
    // The behavioral end-to-end proof (a real send through this exact singleton, against a real
    // database) lives in `mailboxSendPath.integration.test.ts` — this unit test file is
    // deliberately DB-free (a plain `vitest run` blocks real database access; see
    // `SARA_UNIT_TESTS`/`sara_unit_blocked` in `config/database-runtime.ts`), so it can only prove
    // the wiring shape here, not exercise a live send.
    const executorSource = readFileSync(join(__dirname, 'teamMessageTools.ts'), 'utf8')
    expect(executorSource).toContain("from '../../../../coreengine/mailboxPersistencePorts'")

    const persistencePortsSource = readFileSync(
      join(__dirname, '../../../../coreengine/mailboxPersistencePorts.ts'),
      'utf8'
    )
    expect(persistencePortsSource).toContain('creationReady: true')
    expect(persistencePortsSource).toContain(
      'export const coreEngineMailboxAuthority = composeMailboxAuthority()'
    )

    const authoritySource = readFileSync(
      join(__dirname, '../../../../coreengine/mailboxAuthority.ts'),
      'utf8'
    )
    expect(authoritySource).not.toContain('creationReady: false')
  })

  it('server-denies subprocess execution even when the adapter is invoked directly', async () => {
    const result = await executeCanonicalAgentTool(
      {
        tenantId: '10000000-0000-4000-8000-000000000001',
        agentId: '10000000-0000-4000-8000-000000000002',
        toolName: 'team_message_send',
        payload,
        runtime: {
          ...runtime,
          subprocessId: '10000000-0000-4000-8000-000000000099',
        },
      } as never,
      {} as never
    )

    expect(JSON.parse(result)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(JSON.parse(result).message).toContain('MAILBOX_PRINCIPAL_FORBIDDEN')
  })

  it('rejects server-owned identity, idempotency, and conversation fields in model input', async () => {
    for (const forbidden of [
      { tenant_id: '10000000-0000-4000-8000-000000000001' },
      { actor_employee_id: '10000000-0000-4000-8000-000000000002' },
      { conversation_id: '10000000-0000-4000-8000-000000000003' },
      { idempotency_key: 'model-key' },
    ]) {
      const result = await executeCanonicalAgentTool(
        {
          tenantId: '10000000-0000-4000-8000-000000000001',
          agentId: '10000000-0000-4000-8000-000000000002',
          toolName: 'team_message_send',
          payload: { ...payload, ...forbidden },
          runtime,
        },
        {} as never
      )

      expect(JSON.parse(result)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    }
  })

  it('requires kind reply and an exact reply_to_message_id together', async () => {
    for (const invalid of [
      { ...payload, kind: 'reply', reply_to_message_id: null },
      {
        ...payload,
        kind: 'question',
        reply_to_message_id: '10000000-0000-4000-8000-000000000009',
      },
    ]) {
      const result = await executeCanonicalAgentTool(
        {
          tenantId: '10000000-0000-4000-8000-000000000001',
          agentId: '10000000-0000-4000-8000-000000000002',
          toolName: 'team_message_send',
          payload: invalid,
          runtime,
        },
        {} as never
      )

      expect(JSON.parse(result)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    }
  })
})
