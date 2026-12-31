import type { TypeSafeChoiceQuestion } from '../../ai-runtime/adapters/TypeSafeSystemOneAdapter'
import type { ResolvedRuntimeProfile } from '../../ai-runtime/profiles'
import type { SaraToolRuntimeContext } from '../../ai-runtime/tools/canonicalTool'

/** The model set for the small chat helpers; without a choice of its own the workspace's default model. */
export async function chatHelperModel(scope: { tenantId: string; userId?: string }): Promise<ResolvedRuntimeProfile> {
  const { runtimeProfileResolver } = await import('../../ai-runtime/profiles')
  return runtimeProfileResolver.resolve({ ...scope, runtimeKey: 'chat.utility', sourceType: 'chat' })
}

/** True when the set model gave a whole answer: a fallback model or a cut answer decides no knowledge. */
export const answeredBySetModel = (
  response: { provider: string; model: string; stop_reason: string }, set: ResolvedRuntimeProfile
) => response.provider === set.capability.provider && response.model === set.profile.model && response.stop_reason === 'final'

/**
 * The one way to put native Jev questions to a text model: the same questions in words, answered with one
 * of their own choices. Returns undefined for anything else the model says. Which statement is replaced
 * or withdrawn is decided by the set model or not at all; only the older plain comparison of two
 * statements still accepts the workspace's fallback model.
 */
export async function judgeInWords(input: {
  state: Record<string, string>
  questions: Record<string, TypeSafeChoiceQuestion>
  runtime_context: Omit<SaraToolRuntimeContext, 'runtime_key'>
  signal?: AbortSignal
  fallbackMayAnswer?: boolean
}): Promise<{ answers: Record<string, string | undefined>; model: string; trace_id: string }> {
  const [{ AIModelGateway }, { neutralizeServerEnvelopes }] = await Promise.all([
    import('../../ai-runtime/gateway/AIModelGateway'),
    import('../../ai-employees/canonical/runtime/serverEnvelopeNeutralization'),
  ])
  const { tenant_id: tenantId, user_id: userId } = input.runtime_context
  const set = await chatHelperModel({ tenantId, userId })
  const questions = Object.entries(input.questions)
  const response = await new AIModelGateway().generate({ workload: 'chat.utility', resolved_profile: set, signal: input.signal,
    runtime_context: { ...input.runtime_context, runtime_key: 'chat.utility' }, response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: [{ type: 'text', text: questions.map(([name, { instructions, criteria }]) =>
        '## ' + name + '\n' + instructions + '\n' + Object.entries(criteria).map(([key, meaning]) => '- ' + key + ': ' + meaning).join('\n')).join('\n') +
        '\nReturn only a JSON object with one choice string for every question (including each numbered part).' }] },
      { role: 'user', content: [{ type: 'text', text: neutralizeServerEnvelopes(
        Object.entries(input.state).map(([key, value]) => '## ' + key + '\n' + value).join('\n')).text }] },
    ] })
  // The gateway follows the workspace's fallback setting even against an explicit null, so the answer is checked.
  if (!input.fallbackMayAnswer && !answeredBySetModel(response, set)) throw new Error('TEXT_JUDGMENT_INCOMPLETE')
  const parsed = JSON.parse(response.final_text) as Record<string, unknown> | null
  return { model: response.model, trace_id: response.trace_id,
    answers: Object.fromEntries(questions.map(([name, { criteria }]) => {
      const choice = parsed?.[name]
      return [name, typeof choice === 'string' && Object.hasOwn(criteria, choice) ? choice : undefined]
    })) }
}
