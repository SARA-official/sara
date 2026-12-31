import type { ExecuteToolBrokerReadOutput } from './ToolBrokerService'

// A fresh internal read persists under its own key. Only the server-side pager
// needs that key to reopen signed content positions. Never serialize it with the page.
export const freshReceiptKeys = new WeakMap<ExecuteToolBrokerReadOutput, string>()

/** Model-visible disclosure shared by every Tool Broker fresh-read replay fallback. */
export interface ToolBrokerRereadNotice {
  re_read_at: string
  stored_result_reused: false
  message: string
}

export function toolBrokerRereadNotice(reReadAt: string): ToolBrokerRereadNotice {
  const parsed = new Date(reReadAt)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== reReadAt) {
    throw new Error('Fresh Tool Broker replay requires an exact ISO re-read time.')
  }
  return {
    re_read_at: reReadAt,
    stored_result_reused: false,
    message: `Re-read at ${reReadAt}, stored result not reused.`,
  }
}
