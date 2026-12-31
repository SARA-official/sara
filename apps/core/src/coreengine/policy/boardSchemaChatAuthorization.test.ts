import { describe, expect, it } from 'vitest'
import {
  boardSchemaAuthoringExecutionAllowed,
  boardSchemaTypeAdminAllowed,
  boardSchemaChatAgentAttribution,
  isExactBoardSchemaVersion,
  type BoardSchemaExecutionIdentity,
} from './boardSchemaApproval'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const USER_ID = '20000000-0000-4000-8000-000000000001'
const FOREIGN_USER_ID = '20000000-0000-4000-8000-000000000002'
const AGENT_ID = '30000000-0000-4000-8000-000000000001'

function authorizedChatIdentity(
  overrides: Partial<BoardSchemaExecutionIdentity> = {}
): BoardSchemaExecutionIdentity {
  return {
    source: 'chat',
    lane: 'execution',
    intent: 'boards.fields.create',
    tenantId: TENANT_ID,
    principalType: 'human',
    principalId: USER_ID,
    actorType: 'user',
    actorId: USER_ID,
    expectedSchemaVersion: 3,
    requestContext: {
      authenticatedTenantId: TENANT_ID,
      authenticatedUserId: USER_ID,
      authenticatedChatTurnId: 'turn-1',
      actorContext: {
        traceId: 'trace-1',
        source: 'canonical-agent',
        actorType: 'ai_employee',
        actorId: AGENT_ID,
        tenantId: TENANT_ID,
      },
    },
    ...overrides,
  }
}

describe('Board schema authoring execution identity', () => {
  it('requires current admin authority in the exact tenant for type preparation and execution', () => {
    expect(boardSchemaTypeAdminAllowed(TENANT_ID, { tenantId: TENANT_ID, tenantRole: 'admin', isPlatformAdmin: false })).toBe(true)
    expect(boardSchemaTypeAdminAllowed(TENANT_ID, { tenantId: TENANT_ID, tenantRole: 'user', isPlatformAdmin: false })).toBe(false)
    expect(boardSchemaTypeAdminAllowed(TENANT_ID, { tenantId: TENANT_ID, tenantRole: 'viewer', isPlatformAdmin: false })).toBe(false)
    expect(boardSchemaTypeAdminAllowed(TENANT_ID, { tenantId: TENANT_ID, isPlatformAdmin: true })).toBe(true)
    expect(boardSchemaTypeAdminAllowed(TENANT_ID, { tenantId: 'another-tenant', tenantRole: 'admin', isPlatformAdmin: true })).toBe(false)
  })
  it.each(['boards.entity_types.create', 'boards.entity_types.update', 'boards.entity_types.archive'])(
    'allows %s only as a bound Chat approval preview, never as immediate execution', (intent) => {
      const identity = authorizedChatIdentity({ intent, executionMode: 'dry_run', approvalRequested: true })
      expect(boardSchemaAuthoringExecutionAllowed(identity)).toBe(true)
      expect(boardSchemaAuthoringExecutionAllowed({ ...identity, executionMode: undefined })).toBe(false)
      expect(boardSchemaAuthoringExecutionAllowed({ ...identity, approvalRequested: false })).toBe(false)
      expect(boardSchemaAuthoringExecutionAllowed({ ...identity, source: 'routine' })).toBe(false)
      expect(boardSchemaAuthoringExecutionAllowed({ ...identity, requestContext: {
        ...identity.requestContext, authenticatedUserId: FOREIGN_USER_ID,
      } })).toBe(false)
    }
  )
  it('allows a canonical Chat field write on behalf of the authenticated human and attributes SARA separately', () => {
    const identity = authorizedChatIdentity()

    expect(boardSchemaAuthoringExecutionAllowed(identity)).toBe(true)
    expect(boardSchemaChatAgentAttribution(identity)).toBe(AGENT_ID)
  })

  it.each([
    [
      'a foreign authenticated user',
      authorizedChatIdentity({
        requestContext: {
          ...authorizedChatIdentity().requestContext!,
          authenticatedUserId: FOREIGN_USER_ID,
        },
      }),
    ],
    [
      'a foreign authenticated tenant',
      authorizedChatIdentity({
        requestContext: {
          ...authorizedChatIdentity().requestContext!,
          authenticatedTenantId: '10000000-0000-4000-8000-000000000099',
        },
      }),
    ],
    [
      'a scheduled wake without a current Chat turn',
      authorizedChatIdentity({
        requestContext: {
          ...authorizedChatIdentity().requestContext!,
          authenticatedChatTurnId: undefined,
        },
      }),
    ],
    [
      'a blank current Chat turn',
      authorizedChatIdentity({
        requestContext: {
          ...authorizedChatIdentity().requestContext!,
          authenticatedChatTurnId: '  ',
        },
      }),
    ],
    ['a foreign user actor', authorizedChatIdentity({ actorId: FOREIGN_USER_ID })],
    ['a non-Chat source', authorizedChatIdentity({ source: 'automation' })],
    [
      'an agent principal',
      authorizedChatIdentity({
        principalType: 'agent',
        principalId: AGENT_ID,
        actorType: 'agent',
        actorId: AGENT_ID,
      }),
    ],
    [
      'untrusted SARA attribution',
      authorizedChatIdentity({
        requestContext: {
          ...authorizedChatIdentity().requestContext!,
          actorContext: {
            ...authorizedChatIdentity().requestContext!.actorContext!,
            source: 'api',
          },
        },
      }),
    ],
    [
      'an absent exact schema version',
      authorizedChatIdentity({ expectedSchemaVersion: undefined }),
    ],
    ['a negative schema version', authorizedChatIdentity({ expectedSchemaVersion: -1 })],
    [
      'an entity-type write through the narrow field path',
      authorizedChatIdentity({ intent: 'boards.entity_types.update' }),
    ],
    ['a non-execution lane', authorizedChatIdentity({ lane: 'chat' })],
  ])('denies %s', (_label, identity) => {
    expect(boardSchemaAuthoringExecutionAllowed(identity)).toBe(false)
  })

  it('keeps the existing direct human UI authoring path unchanged', () => {
    expect(
      boardSchemaAuthoringExecutionAllowed({
        source: 'ui',
        lane: 'execution',
        intent: 'boards.fields.create',
        tenantId: TENANT_ID,
        principalType: 'human',
        principalId: USER_ID,
        actorType: 'user',
        actorId: USER_ID,
      })
    ).toBe(true)
    expect(
      boardSchemaAuthoringExecutionAllowed({
        source: 'ui',
        lane: 'execution',
        intent: 'boards.fields.create',
        tenantId: TENANT_ID,
        principalType: 'agent',
        principalId: AGENT_ID,
        actorType: 'agent',
        actorId: AGENT_ID,
      })
    ).toBe(false)
  })

  it('accepts only nonnegative integer schema version tokens', () => {
    expect(isExactBoardSchemaVersion(0)).toBe(true)
    expect(isExactBoardSchemaVersion(3)).toBe(true)
    expect(isExactBoardSchemaVersion(undefined)).toBe(false)
    expect(isExactBoardSchemaVersion(3.5)).toBe(false)
    expect(isExactBoardSchemaVersion(-1)).toBe(false)
  })
})
