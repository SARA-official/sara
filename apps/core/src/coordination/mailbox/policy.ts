import type { AuthoritativeTeamMembership, MailboxMutationContext } from './contracts'
import { MailboxFoundationError } from './errors'

export function assertEmployeeMailboxPrincipal(context: MailboxMutationContext): void {
  if (context.principalType !== 'agent') {
    throw new MailboxFoundationError(
      'EMPLOYEE_INELIGIBLE',
      'Mailbox sender must be an AI Employee.'
    )
  }
  if (context.subprocessId !== null) {
    throw new MailboxFoundationError(
      'SUBPROCESS_PROHIBITED',
      'Subprocess principals cannot send employee mailbox messages.'
    )
  }
}

export function assertDistinctMailboxParticipants(input: {
  senderEmployeeId: string
  recipientEmployeeId: string
}): void {
  if (input.senderEmployeeId === input.recipientEmployeeId) {
    throw new MailboxFoundationError(
      'EMPLOYEE_INELIGIBLE',
      'Employee mailbox messages require a different recipient employee.'
    )
  }
}

export function assertAuthoritativeActiveMembership(
  membership: AuthoritativeTeamMembership | null,
  expected: { tenantId: string; employeeId: string }
): asserts membership is AuthoritativeTeamMembership {
  const eligible =
    membership !== null &&
    membership.source === 'authoritative_store' &&
    membership.tenantId === expected.tenantId &&
    membership.employeeId === expected.employeeId &&
    membership.agentStatus === 'active' &&
    membership.membershipEnabled &&
    membership.teamConfigId.length > 0 &&
    Number.isInteger(membership.teamConfigVersion) &&
    membership.teamConfigVersion > 0 &&
    membership.teamConfigHash.length > 0

  if (!eligible) {
    throw new MailboxFoundationError(
      'EMPLOYEE_INELIGIBLE',
      'Employee must have enabled membership in the authoritative active team version.'
    )
  }
}
