import { sql } from 'kysely'
import { env } from '../../config/env'
import { withTenantTransaction } from '../../db/base'
import { listRspamdHamLearningCandidates, markRspamdHamLearned, type RspamdHamCandidate } from '../../db/repositories/emailMessage'

// The installed filter uses per-user Bayes data. A member can belong to several workspaces.
export function rspamdUser(tenantId: string, userId: string): string {
  return process.env.SARA_DEPLOYMENT_MODE === 'foss' ? `${tenantId}:${userId}` : userId
}

function encodeHeader(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value).toString('base64')}?=`
}
function address(value: unknown): string {
  if (!value || typeof value !== 'object') return ''
  const { email, name } = value as { email?: unknown; name?: unknown }
  if (typeof email !== 'string') return ''
  const safeEmail = email.replace(/[\r\n]/g, '')
  return typeof name === 'string' && name ? `${encodeHeader(name.replace(/["\r\n]/g, ''))} <${safeEmail}>` : safeEmail
}
function mime(row: RspamdHamCandidate): string {
  const headers: string[] = []
  const from = address(row.from_addr)
  if (from) headers.push(`From: ${from}`)
  const addresses = (value: unknown) => Array.isArray(value) ? value.map(address).filter(Boolean).join(', ') : ''
  const to = addresses(row.to_addrs), cc = addresses(row.cc_addrs)
  if (to) headers.push(`To: ${to}`)
  if (cc) headers.push(`Cc: ${cc}`)
  headers.push(`Subject: ${encodeHeader((row.subject || '').replace(/[\r\n]+/g, ' '))}`)
  const date = row.sent_at || row.received_at
  if (date) headers.push(`Date: ${new Date(date).toUTCString().replace('GMT', '+0000')}`)
  if (row.message_id_header) headers.push(`Message-ID: ${row.message_id_header.replace(/[\r\n]/g, '')}`)
  if (row.in_reply_to) headers.push(`In-Reply-To: ${row.in_reply_to.replace(/[\r\n]/g, '')}`)
  headers.push('MIME-Version: 1.0')
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n')
  const text = row.body_text?.trim(), html = row.body_html?.trim()
  if (text && html) {
    const boundary = `=_demo_${row.id.slice(0, 8)}`
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    return headers.join('\r\n') + '\r\n\r\n' + `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(row.body_text!)}\r\n--${boundary}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(row.body_html!)}\r\n--${boundary}--\r\n`
  }
  headers.push(`Content-Type: text/${text ? 'plain' : 'html'}; charset=utf-8`, 'Content-Transfer-Encoding: base64')
  return headers.join('\r\n') + '\r\n\r\n' + b64((text ? row.body_text : row.body_html) || '') + '\r\n'
}

// The lane supplies the admitted workspace, cutoff and exact canary cohort.
export async function learnFromSignals(tenantId: string, cutoff: Date | undefined, cohort: readonly string[] | null): Promise<void> {
  const local = process.env.SARA_DEPLOYMENT_MODE === 'foss'
  const controller = env.EMAIL_TRIAGE_RSPAMD_CONTROLLER_URL
  if (local && (!env.EMAIL_TRIAGE_RSPAMD_ENABLED || !controller)) return
  const password = env.EMAIL_TRIAGE_RSPAMD_CONTROLLER_PASSWORD?.trim()
  if (!controller || !(local ? /^http:\/\/127\.0\.0\.1:\d+$/.test(controller) : controller === 'http://127.0.0.1:21334'))
    throw new Error('rspamd learning requires the isolated local controller')
  if (!password) throw new Error('rspamd controller password is empty')
  await withTenantTransaction(tenantId, async ({ trx }) => {
    if (!trx) throw new Error('rspamd learning requires a tenant transaction')
    const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_xact_lock(hashtext('sara.email.spam.learn.owner')) as acquired`.execute(trx)
    if (!lock.rows[0]?.acquired) return
    const scope = { tenantId, trx }
    const candidates = await listRspamdHamLearningCandidates(scope, cutoff, cohort)
    for (const row of candidates) {
      try {
        const user = rspamdUser(tenantId, row.user_id)
        const response = await fetch(`${controller}/learnham`, { method: 'POST', headers: { Password: password, User: user, 'Deliver-To': user, 'Content-Type': 'message/rfc822' }, body: mime(row), redirect: 'error', signal: AbortSignal.timeout(8000) })
        const result = await response.text()
        if (!response.ok && !/already learned/i.test(result)) throw new Error(`controller HTTP ${response.status}`)
        await markRspamdHamLearned(scope, row.id)
      } catch (error) {
        console.error('[EmailSpamLearn] learning failed', row.id, error instanceof Error ? error.message : String(error))
        break
      }
    }
    if (candidates.length === 100) await new Promise(resolve => setTimeout(resolve, 2000))
  })
}
