/** Native evaluators are explicitly scoped; chat/embedding keys remain ineligible. */
export type NativeJudgmentRuntimeKey = 'canonical_agent.tool_intent_normalizer' | 'lagebild.hint_judgment' | 'email.index_classification'
export const NATIVE_JUDGMENT_RUNTIME_KEYS: readonly string[] = [
  'canonical_agent.tool_intent_normalizer',
  'lagebild.hint_judgment',
  'email.index_classification',
]
