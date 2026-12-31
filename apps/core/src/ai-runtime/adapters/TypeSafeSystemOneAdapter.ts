import { z } from 'zod'
import type { ResolvedRuntimeProfile } from '../profiles'
import type { ProviderRequest } from '../gateway/types'

// Official https://docs.typesafe.ai/api and /models, read 2026-10-17.
// This is a native typed evaluator, NOT chat/text generation or a tool-call adapter.
export const TYPE_SAFE_MODELS = ['jev-1.13.0', 'jev-1.14.0', 'jev-latest', 'jev-preview'] as const
export const typeSafeNoulQuestionSchema = z
  .object({
    type: z.literal('noul'),
    instructions: z.union([
      z.string().min(1),
      z.object({
        question: z.string().min(1),
        state: z.record(z.string(), z.unknown()),
      }).strict(),
    ]),
    criteria: z.object({ true: z.string(), false: z.string() }).strict().optional(),
  })
  .strict()
export const typeSafeChoiceQuestionSchema = z
  .object({
    type: z.literal('choice'),
    instructions: z.string().min(1),
    criteria: z.record(z.string().min(1), z.string().min(1)).refine((criteria) => Object.keys(criteria).length >= 2),
  })
  .strict()
export const typeSafeQuestionSchema = z.discriminatedUnion('type', [
  typeSafeNoulQuestionSchema,
  typeSafeChoiceQuestionSchema,
])
export type TypeSafeNoulQuestion = z.infer<typeof typeSafeNoulQuestionSchema>
export type TypeSafeChoiceQuestion = z.infer<typeof typeSafeChoiceQuestionSchema>
export type TypeSafeQuestion = z.infer<typeof typeSafeQuestionSchema>
export interface TypeSafeJudgmentInput {
  state: string | Record<string, unknown> | unknown[]
  questions: Record<string, TypeSafeQuestion>
}
export interface TypeSafeJudgmentResult {
  /** Server-created label; never accepted from the provider response. */
  replacement?: { primary_model: string; selected_model: string; reason: string; http_status: number | null }
  model: string
  answers: Record<string, { type: 'noul'; noul: number } | {
    type: 'choice'; choice: string; confidence: number; probabilities?: Record<string, number>
  }>
  usage?: { input_tokens?: number; output_tokens?: number }
}
export function nativeJudgmentUnsupported(): Error {
  return Object.assign(
    new Error(
      'TypeSafe/Jev supports native intent judgments only; prose, chat tools and embeddings are unsupported.'
    ),
    { code: 'AI_NATIVE_JUDGMENT_ONLY' }
  )
}
export function assertTypeSafeEndpoint(raw: string, operation: 'models' | 'systemone'): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw Object.assign(new Error('TypeSafe endpoint is invalid.'), {
      code: 'TYPESAFE_ENDPOINT_INVALID',
    })
  }
  if (
    url.origin !== 'https://api.typesafe.ai' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== `/v1/${operation}`
  ) {
    throw Object.assign(new Error('TypeSafe requires its fixed HTTPS native endpoint.'), {
      code: 'TYPESAFE_ENDPOINT_INVALID',
    })
  }
  return url.href
}
export function typeSafeModelsEndpoint(baseUrl?: string | null): string {
  const base = (baseUrl || 'https://api.typesafe.ai/v1').replace(/\/+$/, '')
  return assertTypeSafeEndpoint(`${base}/models`, 'models')
}
function assertJson(value: unknown, depth = 0): void {
  if (depth > 64)
    throw Object.assign(new Error('Native judgment exceeds the documented JSON depth.'), { code: 'TYPESAFE_INVALID_REQUEST' })
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) {
    for (const item of value) assertJson(item, depth + 1)
    return
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const item of Object.values(value)) assertJson(item, depth + 1)
    return
  }
  throw Object.assign(new Error('Native judgment state must be finite JSON data.'), { code: 'TYPESAFE_INVALID_REQUEST' })
}
export class TypeSafeSystemOneAdapter {
  buildRequest(profile: ResolvedRuntimeProfile, input: TypeSafeJudgmentInput): ProviderRequest {
    if (
      profile.profile.provider !== 'typesafe' ||
      profile.capability.provider !== 'typesafe' ||
      profile.capability.protocol !== 'typesafe_systemone'
    )
      throw nativeJudgmentUnsupported()
    if (
      !(
        typeof input.state === 'string' ||
        Array.isArray(input.state) ||
        (input.state && typeof input.state === 'object')
      )
    )
      throw new Error('Native judgment state must be a string, object or array.')
    const parsedQuestions = z.record(z.string(), typeSafeQuestionSchema).safeParse(input.questions)
    if (!parsedQuestions.success)
      throw Object.assign(
        new Error(
          'Native questions: received an unsupported shape; expected named noul or choice questions with instructions and matching criteria.'
        ),
        { code: 'TYPESAFE_INVALID_REQUEST' }
      )
    const questions = parsedQuestions.data
    if (!Object.keys(questions).length || Object.keys(questions).some((key) => !key))
      throw new Error('Native judgment requires named questions.')
    const request = { model: profile.profile.model, state: input.state, questions }
    assertJson(request)
    if (Buffer.byteLength(JSON.stringify(request), 'utf8') > 32 * 1024 * 1024)
      throw new Error('Native judgment exceeds the documented 32MiB request limit.')
    return {
      provider: 'typesafe',
      protocol: 'typesafe_systemone',
      request,
      sanitized_request_summary: {
        model: profile.profile.model,
        native_judgment: true,
        question_count: Object.keys(questions).length,
      },
    }
  }
  parseResponse(
    raw: unknown,
    questions: TypeSafeJudgmentInput['questions']
  ): TypeSafeJudgmentResult {
    const parsed = z
      .object({
        model: z.string().min(1),
        answers: z.record(z.string(), z.discriminatedUnion('type', [
          z.object({ type: z.literal('noul'), noul: z.number().finite().min(0).max(1) }).strict(),
          z.object({
            type: z.literal('choice'),
            choice: z.string().min(1),
            confidence: z.number().finite().min(0).max(1),
            probabilities: z.record(z.string().min(1), z.number().finite().min(0).max(1)).optional(),
          }).strict(),
        ])),
        usage: z
          .object({
            input_tokens: z.number().int().nonnegative().optional(),
            output_tokens: z.number().int().nonnegative().optional(),
          })
          .optional(),
      })
      .safeParse(raw)
    if (!parsed.success)
      throw Object.assign(new Error('TypeSafe returned an invalid native judgment response.'), {
        code: 'TYPESAFE_INVALID_RESPONSE',
      })
    const result = parsed.data
    if (
      Object.keys(result.answers).length !== Object.keys(questions).length ||
      Object.keys(questions).some((key) => !Object.hasOwn(result.answers, key))
    ) {
      throw Object.assign(
        new Error('Native judgment response must answer every requested question exactly once.'),
        { code: 'TYPESAFE_INVALID_RESPONSE' }
      )
    }
    for (const [key, question] of Object.entries(questions)) {
      const answer = result.answers[key]
      if (answer.type !== question.type || (question.type === 'choice' && (
        answer.type !== 'choice' ||
        !Object.hasOwn(question.criteria, answer.choice) ||
        (answer.probabilities !== undefined && Object.keys(answer.probabilities).some(
          (label) => !Object.hasOwn(question.criteria, label)
        ))
      ))) {
        throw Object.assign(new Error('Native answer type or choice label must match its question.'), {
          code: 'TYPESAFE_INVALID_RESPONSE',
        })
      }
    }
    return result
  }
}
