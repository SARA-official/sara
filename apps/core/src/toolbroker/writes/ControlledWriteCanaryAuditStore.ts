import { getDatabase } from '../../config/database'
import type { ControlledWriteCanaryLinkage } from './ControlledWriteCanaryContracts'

interface ControlledWriteCanaryLinkageRow {
  proposal_id: string
  command_id: string
  command_action_log_id: string | null
  audit_id: string | null
  audit_action_log_id: string | null
  external_ref: string | null
  action_log_id: string | null
}

export function controlledWriteCanaryLinkageFromRow(
  row: ControlledWriteCanaryLinkageRow | null,
  proposalId: string,
  commandId: string
): ControlledWriteCanaryLinkage {
  const valid = Boolean(
    row &&
    row.proposal_id === proposalId &&
    row.command_id === commandId &&
    row.audit_id &&
    row.action_log_id &&
    row.command_action_log_id === row.action_log_id &&
    row.audit_action_log_id === row.action_log_id
  )
  return {
    valid,
    proposal_id: proposalId,
    command_id: commandId,
    audit_id: row?.audit_id ?? null,
    action_log_id: row?.action_log_id ?? null,
    external_ref: row?.external_ref ?? null,
  }
}

export interface ControlledWriteCanaryAuditPort {
  verify(input: {
    tenantId: string
    proposalId: string
    commandId: string
  }): Promise<ControlledWriteCanaryLinkage>
}

export class ControlledWriteCanaryAuditStore implements ControlledWriteCanaryAuditPort {
  constructor(private readonly db = getDatabase()) {}

  async verify(input: {
    tenantId: string
    proposalId: string
    commandId: string
  }): Promise<ControlledWriteCanaryLinkage> {
    const row = await this.db
      .selectFrom('tool_broker_write_proposal as proposal')
      .innerJoin('tool_broker_write_command as command', 'command.proposal_id', 'proposal.id')
      .leftJoin('tool_broker_write_audit as audit', 'audit.command_id', 'command.id')
      .leftJoin('action_log as action', 'action.id', 'command.action_log_id')
      .select([
        'proposal.id as proposal_id',
        'command.id as command_id',
        'command.action_log_id as command_action_log_id',
        'audit.id as audit_id',
        'audit.action_log_id as audit_action_log_id',
        'audit.external_ref',
        'action.id as action_log_id',
      ])
      .where('proposal.tenant_id', '=', input.tenantId)
      .where('proposal.id', '=', input.proposalId)
      .where('command.id', '=', input.commandId)
      .executeTakeFirst()
    return controlledWriteCanaryLinkageFromRow(row ?? null, input.proposalId, input.commandId)
  }
}
