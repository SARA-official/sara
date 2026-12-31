import {
  assertJsonPayloadWithinBytes,
  AuthenticatedJsonPayloadCipher,
  type AuthenticatedJsonCipherBoundary,
  type AuthenticatedJsonContext,
  type AuthenticatedJsonEnvelope,
  type JsonValue,
} from '../../../security/AuthenticatedJsonPayloadCipher'
import { SEMANTIC_MEMORY_ITEM_PAYLOAD_MAX_BYTES } from './SemanticMemoryPayloadLimits'

export const SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES = SEMANTIC_MEMORY_ITEM_PAYLOAD_MAX_BYTES

interface SemanticWikiRevisionPayloadContext {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly revisionId: string
  readonly payloadSchemaVersion: string
}

export interface EncryptSemanticWikiRevisionPayloadInput extends SemanticWikiRevisionPayloadContext {
  readonly payload: JsonValue
}

export interface DecryptSemanticWikiRevisionPayloadInput extends SemanticWikiRevisionPayloadContext {
  readonly envelope: AuthenticatedJsonEnvelope
}

export class SemanticWikiRevisionPayloadAdapter {
  constructor(
    private readonly cipher: AuthenticatedJsonCipherBoundary = new AuthenticatedJsonPayloadCipher()
  ) {}

  encryptSubmitted(input: EncryptSemanticWikiRevisionPayloadInput): AuthenticatedJsonEnvelope {
    return this.encrypt(input, wikiContext(input, 'submitted'))
  }

  decryptSubmitted(input: DecryptSemanticWikiRevisionPayloadInput): JsonValue {
    return this.decrypt(input, wikiContext(input, 'submitted'))
  }

  encryptSemanticDiff(input: EncryptSemanticWikiRevisionPayloadInput): AuthenticatedJsonEnvelope {
    return this.encrypt(input, wikiContext(input, 'semantic_diff'))
  }

  decryptSemanticDiff(input: DecryptSemanticWikiRevisionPayloadInput): JsonValue {
    return this.decrypt(input, wikiContext(input, 'semantic_diff'))
  }

  encryptResult(input: EncryptSemanticWikiRevisionPayloadInput): AuthenticatedJsonEnvelope {
    return this.encrypt(input, wikiContext(input, 'result'))
  }

  decryptResult(input: DecryptSemanticWikiRevisionPayloadInput): JsonValue {
    return this.decrypt(input, wikiContext(input, 'result'))
  }

  private encrypt(
    input: EncryptSemanticWikiRevisionPayloadInput,
    context: AuthenticatedJsonContext
  ): AuthenticatedJsonEnvelope {
    assertJsonPayloadWithinBytes(input.payload, SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES)
    return this.cipher.encrypt(input.payload, context, SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES)
  }

  private decrypt(
    input: DecryptSemanticWikiRevisionPayloadInput,
    context: AuthenticatedJsonContext
  ): JsonValue {
    const payload = this.cipher.decrypt(
      input.envelope,
      context,
      SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES
    )
    assertJsonPayloadWithinBytes(payload, SEMANTIC_WIKI_REVISION_FIELD_MAX_BYTES)
    return payload
  }
}

type WikiRevisionField = 'submitted' | 'semantic_diff' | 'result'

function wikiContext(
  input: SemanticWikiRevisionPayloadContext,
  field: WikiRevisionField
): AuthenticatedJsonContext {
  return {
    tenantId: input.tenantId,
    workspaceKey: input.workspaceKey,
    recordType: 'object_wiki_revision',
    recordId: input.revisionId,
    field,
    payloadSchemaVersion: `object-wiki-revision/${field}/${input.payloadSchemaVersion}`,
    purpose: `semantic-memory.wiki-revision.${field}`,
  }
}
