import {
  getCapabilityMethodPermissionV1,
  type CapabilityRpcRequestV1,
} from '@sara/plugin-contracts'

import {
  brokerVerifiedSubject,
  isBrokerInvocationContext,
  type BrokerInvocationContext,
  type PermissionReauthorizationPort,
} from './types'

export type BrokerAuthorizationDecision =
  | { readonly allowed: true; readonly permission: string | null }
  | {
      readonly allowed: false
      readonly permission: string | null
      readonly reason:
        | 'unverified_context'
        | 'undeclared'
        | 'ungranted'
        | 'reauthorization_denied'
        | 'revoked'
        | 'stale_epoch'
        | 'wrong_subject'
    }

const denied = (
  permission: string | null,
  reason: Exclude<BrokerAuthorizationDecision, { readonly allowed: true }>['reason']
): BrokerAuthorizationDecision => ({ allowed: false, permission, reason })

const sameActor = (
  left: BrokerInvocationContext['actor'],
  right: BrokerInvocationContext['actor']
): boolean =>
  left.actor_id === right.actor_id &&
  left.actor_type === right.actor_type &&
  left.scopes.length === right.scopes.length &&
  left.scopes.every((scope, index) => scope === right.scopes[index])

/** Local snapshot checks are only a fast deny; the injected authority must reauthorize every use. */
export const authorizeCapabilityRequest = async (
  request: CapabilityRpcRequestV1,
  context: BrokerInvocationContext,
  port: PermissionReauthorizationPort
): Promise<BrokerAuthorizationDecision> => {
  const permission = getCapabilityMethodPermissionV1(request.method)
  if (!isBrokerInvocationContext(context)) return denied(permission, 'unverified_context')
  if (permission === null) return { allowed: true, permission }

  if (!context.permissionSnapshot.declared.includes(permission))
    return denied(permission, 'undeclared')
  if (!context.permissionSnapshot.effective_capabilities.includes(permission))
    return denied(permission, 'ungranted')

  const current = await port.reauthorize({
    subject: brokerVerifiedSubject(context),
    permission,
    signal: context.signal,
  })

  if (
    current.tenantId !== context.tenantId ||
    current.installationId !== context.installationId ||
    current.pluginId !== context.pluginId ||
    !sameActor(current.actor, context.actor) ||
    current.permission !== permission
  ) {
    return denied(permission, 'wrong_subject')
  }
  if (current.permissionEpoch !== context.permissionSnapshot.permission_epoch)
    return denied(permission, 'stale_epoch')
  if (current.revoked) return denied(permission, 'revoked')
  if (!current.declared) return denied(permission, 'undeclared')
  if (!current.granted) return denied(permission, 'ungranted')
  if (current.decision !== 'allow') return denied(permission, 'reauthorization_denied')
  return { allowed: true, permission }
}
