import { z } from 'zod'
import { coreIntentSchema } from './intents/schemas'

export const answerOnlyCommandSchema = z.object({
  type: z.literal('answer_only'),
  answer: z.string().trim().min(1),
})

export const toolCallCommandSchema = z.object({
  type: z.literal('tool_call'),
  intent: coreIntentSchema,
  tool_name: z.string().trim().min(1).optional(),
  tool_schema_hash: z.string().trim().min(1).optional(),
})

export const clarifyCommandSchema = z.object({
  type: z.literal('clarify'),
  question: z.string().trim().min(1),
  options: z.array(z.string().trim().min(1)).optional(),
})

export const coreCommandEnvelopeSchema = z.discriminatedUnion('type', [
  answerOnlyCommandSchema,
  toolCallCommandSchema,
  clarifyCommandSchema,
])

export type CoreCommandEnvelope = z.infer<typeof coreCommandEnvelopeSchema>
