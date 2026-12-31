import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { guestAccessService } from '../../GuestAccessService'
import {
  evaluateOutboundGate,
  outboundMailHardOff,
  type OutboundGateDecision,
  type OutboundGateMode,
} from './OutboundHardGate'

type GateDatabase = Kysely<Database> | Transaction<Database>
export interface OutboundGateSettingRead {
  mode: OutboundGateMode | null
  hard_off: boolean
  readable: boolean
  updated_by: string | null
  updated_at: string | null
}
type SettingRow = { mode: string; updated_by: string; updated_at: Date | string }
const validMode = (mode: unknown): mode is OutboundGateMode =>
  mode === 'off' || mode === 'own_addresses_only' || mode === 'normal' || mode === 'human_external'
const iso = (value: Date | string) => new Date(value).toISOString()

/** This dedicated setting has one resolver and no runtime/proposal cache or write adapter. */
export async function readOutboundGateSetting(
  db: GateDatabase,
  tenantId: string
): Promise<OutboundGateSettingRead> {
  try {
    const { rows } = await sql<SettingRow>`
      SELECT mode, updated_by, updated_at FROM public.outbound_hard_gate_setting
      WHERE tenant_id = ${tenantId}::uuid
    `.execute(db)
    const row = rows[0]
    if (row && !validMode(row.mode)) throw new Error('Unreadable outbound gate mode')
    return {
      mode: row ? row.mode as OutboundGateMode : 'normal',
      hard_off: outboundMailHardOff(), readable: true,
      updated_by: row?.updated_by ?? null, updated_at: row ? iso(row.updated_at) : null,
    }
  } catch {
    return { mode: null, hard_off: outboundMailHardOff(), readable: false, updated_by: null, updated_at: null }
  }
}

export async function evaluateOutboundGateForSender(
  db: GateDatabase,
  input: { tenantId: string; userId: string; recipients: { to: unknown; cc?: unknown; bcc?: unknown }; initiatedBy?: 'human_click' | 'ai_or_system' | null; approvalMatches?: boolean
    /** Asked while the user's own request is running, not by the later dispatch. */
    sessionClick?: boolean }
): Promise<OutboundGateDecision> {
  const setting = await readOutboundGateSetting(db, input.tenantId)
  // A click counts only as far as this session may send for the user. The dispatch later on has no
  // session; it sends what was approved here, bound by the approval hash.
  if (input.sessionClick && setting.mode !== 'off' && await guestAccessService.mailLimit(input.userId, db) === 'own_addresses') {
    setting.mode = 'own_addresses_only'
  }
  let ownAddresses: string[] | null = []
  if (setting.readable && setting.mode !== 'off') {
    try {
      const { rows } = await sql<{ account_email: string | null }>`
        SELECT account_email FROM public.integration_account
        WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid
          AND status = 'active' AND provider IN ('google', 'microsoft', 'imap')
      `.execute(db)
      ownAddresses = rows.some(row => row.account_email === null) ? null : rows.map(row => row.account_email!)
    } catch { ownAddresses = null }
  }
  return evaluateOutboundGate({
    mode: setting.mode, hardOff: outboundMailHardOff(), recipients: input.recipients, ownAddresses,
    initiatedBy: input.initiatedBy, approvalMatches: input.approvalMatches,
  })
}

/** Only the human Settings route calls this setter; old/new/user are committed together. */
export async function writeOutboundGateSetting(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; mode: OutboundGateMode }
): Promise<OutboundGateSettingRead> {
  if (!validMode(input.mode)) throw new Error('Invalid outbound gate mode')
  return db.transaction().execute(async tx => {
    // The insert also serializes concurrent first writes, before the row lock and old-value audit.
    await sql`
      INSERT INTO public.outbound_hard_gate_setting (tenant_id, mode, updated_by)
      VALUES (${input.tenantId}::uuid, 'normal', ${input.userId}::uuid)
      ON CONFLICT (tenant_id) DO NOTHING
    `.execute(tx)
    const prior = await sql<SettingRow>`
      SELECT mode, updated_by, updated_at FROM public.outbound_hard_gate_setting
      WHERE tenant_id = ${input.tenantId}::uuid FOR UPDATE
    `.execute(tx)
    const before = prior.rows[0]
    if (!before || !validMode(before.mode)) throw new Error('Outbound gate setting unavailable')
    const changed = await sql<SettingRow>`
      UPDATE public.outbound_hard_gate_setting
      SET mode = ${input.mode}, updated_by = ${input.userId}::uuid, updated_at = now()
      WHERE tenant_id = ${input.tenantId}::uuid RETURNING mode, updated_by, updated_at
    `.execute(tx)
    await sql`
      INSERT INTO public.outbound_hard_gate_setting_audit (tenant_id, old_mode, new_mode, changed_by)
      VALUES (${input.tenantId}::uuid, ${before.mode}, ${input.mode}, ${input.userId}::uuid)
    `.execute(tx)
    const row = changed.rows[0]!
    return { mode: row.mode as OutboundGateMode, hard_off: outboundMailHardOff(), readable: true,
      updated_by: row.updated_by, updated_at: iso(row.updated_at) }
  })
}
