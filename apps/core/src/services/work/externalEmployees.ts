import type { ExternalHarness } from '../../config/database'

/**
 * The employees who build SARA. Their harness keeps SARA's own loop away from them, and names them.
 * Two that share a harness are told apart by the model a session reports; the model itself is only
 * information. The first of a harness takes every session no other one claims.
 */
export const EXTERNAL_EMPLOYEES: ReadonlyArray<{ key: string; name: string; harness: ExternalHarness; model?: { name: string; sessions: RegExp } }> = [
  { key: 'external_astra', name: 'Astra', harness: 'codex' },
  { key: 'external_claude', name: 'Claude', harness: 'claude' },
  { key: 'external_deepseek', name: 'DeepSeek', harness: 'dsh' },
  { key: 'external_qwen', name: 'Qwen', harness: 'qwen' },
  { key: 'external_qwen_ds', name: 'Qwen Code (ds)', harness: 'qwen', model: { name: 'DeepSeek', sessions: /deepseek/iu } },
]
