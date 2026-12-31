import type { AuthUser } from './auth'
import { guestAccessService, OwnStepRefusedError } from '../services/GuestAccessService'

/**
 * The steps that belong to the user himself, checked at the one entrance every signed-in request
 * passes. `decide`: he may let a guest do it for him.
 *
 * Not here, because the address alone does not say whether something is decided:
 * - orders, Themen and Meilensteine: `services/work/ownerDecides.ts`
 * - sending mail and its retry, cancel, reconcile, reopen (depends on the recipients): the mail gate
 * - switching on write access of a connection: `UconnectorWriteAuthorizationService`
 */
export const OWN_DECISION_ROUTES: ReadonlySet<string> = new Set([
  // Approval boxes in the chat, approvals of single actions, what SARA learned
  'POST /api/chat/threads/:threadId/approvals/:approvalId/decision',
  'POST /api/approvals/:actionLogId/approve',
  'POST /api/approvals/:actionLogId/reject',
  'POST /api/autonomy/learnings/:id/approve',
  'POST /api/autonomy/learnings/:id/reject',
  'POST /api/work-items/approvals/:approvalId/approve',
  'POST /api/work-items/approvals/:approvalId/reject',
  // Entscheiden: proposals and the choice between options
  'POST /api/proposals/:id/accept',
  'POST /api/proposals/:id/reject',
  'POST /api/proposals/:id/cancel',
  'POST /api/proposals/:id/execute',
  'POST /api/proposals/:id/send',
  'POST /api/decide/feedback',
  'POST /api/plugins/dev-control/decisions/:id/answer',
  'POST /api/companies/:id/acceptance/decisions',
  'POST /api/companies/:id/acceptance/decisions/:decisionId/revoke',
  // Writing into connected services: every single write waits for his click
  'POST /api/tool-broker/write-proposals/:id/confirm',
  'POST /api/tool-broker/write-proposals/:id/execute',
  'POST /api/tool-broker/write-proposals/:id/cancel',
  'POST /api/uconnector/write-requests/:writeRequestId/approve',
  'POST /api/uconnector/write-requests/:writeRequestId/execute',
  'POST /api/uconnector/write-requests/:writeRequestId/cancel',
])

/**
 * Administration a guest never does, whatever he may decide: members, settings, employees, rights,
 * connections, keys, and the main user's own account. Reading is governed by his role, which is
 * never the one of an administrator.
 */
const ADMINISTRATION = new RegExp('^/api/(?:admin|guests|settings|tenants?|workspace|policies|policy-assignments|team-config'
  + '|agents|employees|ai-runtime|runtime/effective|prompts|connectors|connections|integrations|uconnector'
  + '|user/(?:account-deletion|ai-runtime|api-keys|avatar|data-export|password|profile|sessions)|users/settings|users/proactive$)(?:/|$)', 'u')
/** Work that happens to live there: fetching data, asking it, a proposal somebody else confirms. */
const WORK = /\/(?:sync|query|write-proposal|write-requests|preview)$/u

export function isAdministration(method: string, route: string): boolean {
  return method !== 'GET' && method !== 'HEAD' && ADMINISTRATION.test(route) && !WORK.test(route)
}

export async function assertOwnStepRoute(method: string, route: string | undefined, user: AuthUser): Promise<void> {
  // Nobody but a guest is asked anything, so for everybody else this costs no question to the database.
  if (!user.guest || !route) return
  if (OWN_DECISION_ROUTES.has(`${method} ${route}`)) await guestAccessService.assertOwnDecision(user.id, 'decide')
  else if (isAdministration(method, route)) throw new OwnStepRefusedError('setting', user.guest)
}
