import { describe, expect, it } from 'vitest'
import {
  headlessTaskProviderAttribution,
  taskReadPrincipalRefusal,
  TASK_READ_PRINCIPAL_REQUIRED_MESSAGE,
  resolveCanonicalAgentLoopPrincipal,
  resolveCanonicalAgentRunPrincipal,
} from './runPrincipal'

const AUTH_ID = '11111111-1111-4111-8111-111111111111'
const PROFILE_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_AUTH_ID = '33333333-3333-4333-8333-333333333333'

describe('headless Task provider attribution', () => {
  const taskRun = {
    sourceType: 'task',
    source: 'heartbeat',
    agentId: AUTH_ID,
    taskId: PROFILE_ID,
    runId: OTHER_AUTH_ID,
  }

  it('binds a scheduled Task call to its employee, Task, and run', () => {
    expect(headlessTaskProviderAttribution(taskRun)).toEqual({
      service_principal: `agent:${AUTH_ID}`,
      logical_request_id: `task:${PROFILE_ID}:run:${OTHER_AUTH_ID}`,
    })
  })

  it('does not grant a headless principal to manual or non-Task calls', () => {
    expect(headlessTaskProviderAttribution({ ...taskRun, source: 'manual' })).toBeNull()
    expect(headlessTaskProviderAttribution({ ...taskRun, sourceType: 'chat' })).toBeNull()
  })
})

describe('canonical run principal', () => {
  it('maps a task human creator profile to the auth id of its row', () => {
    expect(
      resolveCanonicalAgentRunPrincipal({
        requestedByUserId: null,
        humanCreatorProfile: { id: PROFILE_ID, user_id: AUTH_ID },
      })
    ).toEqual({ authUserId: AUTH_ID, profileId: PROFILE_ID })
  })

  it('has no principal without a requester and without a human creator', () => {
    expect(resolveCanonicalAgentRunPrincipal({ requestedByUserId: null })).toBeNull()
    expect(
      resolveCanonicalAgentRunPrincipal({ requestedByUserId: null, humanCreatorProfile: null })
    ).toBeNull()
  })

  it('never lets a creator profile id act when its row carries no auth id', () => {
    for (const user_id of [undefined, null, '', '  ']) {
      expect(
        resolveCanonicalAgentRunPrincipal({
          requestedByUserId: null,
          humanCreatorProfile: { id: PROFILE_ID, user_id },
        })
      ).toBeNull()
    }
  })

  it('never treats a requester profile row as a principal without the requester', () => {
    expect(
      resolveCanonicalAgentRunPrincipal({
        requestedByUserId: null,
        requesterProfile: { id: PROFILE_ID, user_id: AUTH_ID },
      })
    ).toBeNull()
  })

  it('keeps a chat requester (already an auth id) unchanged', () => {
    expect(
      resolveCanonicalAgentRunPrincipal({
        requestedByUserId: AUTH_ID,
        requesterProfile: { id: PROFILE_ID, user_id: AUTH_ID },
      })
    ).toEqual({ authUserId: AUTH_ID, profileId: PROFILE_ID })
    // No profile row in the tenant: the server-derived requester still is the principal.
    expect(resolveCanonicalAgentRunPrincipal({ requestedByUserId: AUTH_ID })).toEqual({
      authUserId: AUTH_ID,
      profileId: null,
    })
  })

  it('prefers the requester over a human creator', () => {
    expect(
      resolveCanonicalAgentRunPrincipal({
        requestedByUserId: OTHER_AUTH_ID,
        humanCreatorProfile: { id: PROFILE_ID, user_id: AUTH_ID },
      })
    ).toEqual({ authUserId: OTHER_AUTH_ID, profileId: null })
  })

  it('keeps the signup-trigger shape, where the profile id equals the auth id', () => {
    expect(
      resolveCanonicalAgentRunPrincipal({
        requestedByUserId: AUTH_ID,
        requesterProfile: { id: AUTH_ID, user_id: AUTH_ID },
      })
    ).toEqual({ authUserId: AUTH_ID, profileId: AUTH_ID })
  })

  it('normalizes a requester spelled as a profile id to the auth id', () => {
    const principal = resolveCanonicalAgentRunPrincipal({
      requestedByUserId: PROFILE_ID,
      requesterProfile: { id: PROFILE_ID, user_id: AUTH_ID },
    })
    expect(principal).toEqual({ authUserId: AUTH_ID, profileId: PROFILE_ID })
    expect(principal?.authUserId).not.toBe(PROFILE_ID)
  })

  it('does not attach a foreign profile to a requester it does not belong to', () => {
    expect(
      resolveCanonicalAgentRunPrincipal({
        requestedByUserId: AUTH_ID,
        requesterProfile: { id: PROFILE_ID, user_id: OTHER_AUTH_ID },
      })
    ).toEqual({ authUserId: AUTH_ID, profileId: null })
  })
})

describe('canonical loop principal', () => {
  it('uses the principal a loader declared, including a declared absence', () => {
    const declared = { authUserId: AUTH_ID, profileId: PROFILE_ID }
    expect(
      resolveCanonicalAgentLoopPrincipal({
        requestedByUserId: null,
        context: { principal: declared },
      })
    ).toBe(declared)
    expect(
      resolveCanonicalAgentLoopPrincipal({
        requestedByUserId: null,
        context: { principal: null, currentInteraction: { id: PROFILE_ID, user_id: AUTH_ID } },
      })
    ).toBeNull()
  })

  it('never acts as a displayed profile (chore/research assignee) without a requester', () => {
    expect(
      resolveCanonicalAgentLoopPrincipal({
        requestedByUserId: null,
        context: { currentInteraction: { id: PROFILE_ID, user_id: AUTH_ID } },
      })
    ).toBeNull()
    expect(
      resolveCanonicalAgentLoopPrincipal({ requestedByUserId: null, context: null })
    ).toBeNull()
  })

  it('acts as the requester when the loader declared nothing', () => {
    expect(
      resolveCanonicalAgentLoopPrincipal({
        requestedByUserId: AUTH_ID,
        context: { currentInteraction: { id: PROFILE_ID, user_id: AUTH_ID } },
      })
    ).toEqual({ authUserId: AUTH_ID, profileId: PROFILE_ID })
  })
})


describe('Task read-door principal', () => {
  it.each(['workspace_read', 'connected_system_read', 'connected_result_read', 'connected_record_find', 'item_open_questions_read'])(
    'refuses %s without a human principal, never borrowing the employee identity', toolName => {
      expect(taskReadPrincipalRefusal({ readSurface: 'task', userId: null, toolName }))
        .toBe(TASK_READ_PRINCIPAL_REQUIRED_MESSAGE)
      expect(taskReadPrincipalRefusal({ readSurface: 'task', userId: AUTH_ID, toolName })).toBeNull()
      expect(taskReadPrincipalRefusal({ readSurface: 'chat', userId: null, toolName })).toBeNull()
    })
  it('keeps requester/profile normalization at the existing principal resolver', () => {
    const principal = resolveCanonicalAgentRunPrincipal({ requestedByUserId: PROFILE_ID,
      requesterProfile: { id: PROFILE_ID, user_id: AUTH_ID } })!
    expect(principal.authUserId).toBe(AUTH_ID)
    expect(taskReadPrincipalRefusal({ readSurface: 'task', userId: principal.authUserId,
      toolName: 'workspace_read' })).toBeNull()
    expect(taskReadPrincipalRefusal({ readSurface: 'task', userId: null,
      toolName: 'task_comment_create' })).toBeNull()
  })
})
