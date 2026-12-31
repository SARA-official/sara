import { AsyncLocalStorage } from 'node:async_hooks'
import { getDatabaseTenantContext } from '../../DatabaseTenantContext'

interface HumanClick {
  tenantId: string
  userId: string
  draftId: string
  requestId: string
}
const clicks = new AsyncLocalStorage<HumanClick>()

/** Only the authenticated user-session POST /api/outbound/send route enters this scope.
 * Never derive this capability from body fields, actor headers, a model, or queue processors.
 */
export function runWithHumanSendClick<T>(click: HumanClick, work: () => T): T {
  if (getDatabaseTenantContext()?.canonicalAgentOperation) throw new Error('OUTBOUND_HUMAN_CLICK_REQUIRED')
  return clicks.run(Object.freeze({ ...click }), work)
}

export function hasHumanSendClick(click: HumanClick): boolean {
  const scope = clicks.getStore()
  const context = getDatabaseTenantContext()
  return !context?.canonicalAgentOperation && scope !== undefined &&
    scope.tenantId === click.tenantId && scope.userId === click.userId &&
    scope.draftId === click.draftId && scope.requestId === click.requestId
}

export type HumanOutboundAction = 'cancel' | 'retry' | 'reconcile' | 'reopen'
interface HumanControl { tenantId: string; userId: string; sendId: string; action: HumanOutboundAction }
const controls = new AsyncLocalStorage<HumanControl>()

/** Only verified user-session delivery command routes issue this scope. */
export function runWithHumanOutboundControl<T>(control: HumanControl, work: () => T): T {
  if (getDatabaseTenantContext()?.canonicalAgentOperation) throw new Error('OUTBOUND_HUMAN_COMMAND_REQUIRED')
  return controls.run(Object.freeze({ ...control }), work)
}
export function hasHumanOutboundControl(control: HumanControl): boolean {
  const scope = controls.getStore()
  return !getDatabaseTenantContext()?.canonicalAgentOperation && scope !== undefined &&
    scope.tenantId === control.tenantId && scope.userId === control.userId &&
    scope.sendId === control.sendId && scope.action === control.action
}
