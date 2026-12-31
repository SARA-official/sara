import {
  assertJsonPayloadWithinBytes,
  AuthenticatedJsonPayloadCipher,
  type AuthenticatedJsonCipherBoundary,
  type AuthenticatedJsonContext,
  type AuthenticatedJsonEnvelope,
  type JsonValue,
} from '../../../security/AuthenticatedJsonPayloadCipher'
import { SEMANTIC_MEMORY_ITEM_PAYLOAD_MAX_BYTES } from './SemanticMemoryPayloadLimits'

export const SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES = SEMANTIC_MEMORY_ITEM_PAYLOAD_MAX_BYTES

interface SemanticPerspectivePayloadContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly assessmentId: string
  readonly payloadSchemaVersion: string
}

export interface EncryptSemanticPerspectiveReasoningInput extends SemanticPerspectivePayloadContext {
  readonly reasoning: JsonValue
}

export interface DecryptSemanticPerspectiveReasoningInput extends SemanticPerspectivePayloadContext {
  readonly envelope: AuthenticatedJsonEnvelope
}

export type SemanticPerspectivePayloadAdapterErrorCode =
  'SEMANTIC_PERSPECTIVE_REASONING_SHAPE_INVALID'

export class SemanticPerspectivePayloadAdapterError extends Error {
  constructor(readonly code: SemanticPerspectivePayloadAdapterErrorCode) {
    super(code)
    this.name = 'SemanticPerspectivePayloadAdapterError'
  }
}

export class SemanticPerspectivePayloadAdapter {
  constructor(
    private readonly cipher: AuthenticatedJsonCipherBoundary = new AuthenticatedJsonPayloadCipher()
  ) {}

  encryptReasoning(input: EncryptSemanticPerspectiveReasoningInput): AuthenticatedJsonEnvelope {
    const reasoning = requireReasoningObject(input.reasoning)
    assertJsonPayloadWithinBytes(reasoning, SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES)
    return this.cipher.encrypt(
      reasoning,
      perspectiveContext(input),
      SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES
    )
  }

  decryptReasoning(
    input: DecryptSemanticPerspectiveReasoningInput
  ): Readonly<Record<string, JsonValue>> {
    const reasoning = this.cipher.decrypt(
      input.envelope,
      perspectiveContext(input),
      SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES
    )
    assertJsonPayloadWithinBytes(reasoning, SEMANTIC_PERSPECTIVE_REASONING_MAX_BYTES)
    return requireReasoningObject(reasoning)
  }
}

function perspectiveContext(input: SemanticPerspectivePayloadContext): AuthenticatedJsonContext {
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    recordType: 'atomic_unit_perspective_assessment',
    recordId: input.assessmentId,
    field: 'reasoning',
    payloadSchemaVersion: `atomic-unit-perspective-assessment/reasoning/${input.payloadSchemaVersion}`,
    purpose: 'semantic-memory.perspective.reasoning',
  }
}

function requireReasoningObject(reasoning: JsonValue): Readonly<Record<string, JsonValue>> {
  if (reasoning === null || Array.isArray(reasoning) || typeof reasoning !== 'object') {
    failShape()
  }
  return reasoning
}

function failShape(): never {
  throw new SemanticPerspectivePayloadAdapterError('SEMANTIC_PERSPECTIVE_REASONING_SHAPE_INVALID')
}
