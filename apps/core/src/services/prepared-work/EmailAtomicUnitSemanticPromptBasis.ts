import {ContactMailFieldCandidateSchema, type ContactMailExtractionSource} from '../atomic-units/ContactMailEnrichmentContracts'
import { createHash } from 'node:crypto'

import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import { isEmailSemanticTextEvidenceBasis, type EmailAtomicUnitEvidenceBasis } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'

export type EmailPromptEvidenceBasis = EmailAtomicUnitEvidenceBasis & {
  readonly promptText: string
}

export type SelectEmailAtomicUnitSemanticPromptBasesResult =
  | { readonly ok: true; readonly bases: readonly EmailPromptEvidenceBasis[] }
  | {
      readonly ok: false
      readonly code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS' | 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'
    }

const ContactSourceIdentitySchema=ContactMailFieldCandidateSchema.shape.source.pick({
  mailId:true,mailDate:true,objectRefId:true,sourceHash:true,sourceVersion:true,
}).passthrough()

/** Contact-only input still comes from the canonical server-owned source envelope. */
export function hasEmailContactEnrichmentSources(sources:readonly ContactMailExtractionSource[]=[]):boolean {
  return sources.some(source=>ContactSourceIdentitySchema.safeParse(source).success &&
    (source.direction==='inbound'||source.direction==='outbound') && typeof source.senderAddress==='string' && source.senderAddress.includes('@') &&
    typeof source.untrustedText==='string' && source.untrustedText.trim().length>0)
}

/** Canonical content and source-policy fence shared by live extraction and offline replay. */
export function selectEmailAtomicUnitSemanticPromptBases(
  bases: readonly EmailAtomicUnitEvidenceBasis[],
  referenceOnlySpeakerContext: readonly {readonly text:string;readonly links?:unknown}[] = [],
  contactSources: readonly ContactMailExtractionSource[] = []
): SelectEmailAtomicUnitSemanticPromptBasesResult {
  if ([...referenceOnlySpeakerContext,...contactSources].some(segment=>redactSensitiveText(JSON.stringify(segment))!==JSON.stringify(segment)))
    return {ok:false,code:'EMAIL_EXTRACTION_SENSITIVE_BASIS'}
  if (bases.length === 0) return hasEmailContactEnrichmentSources(contactSources)
    ? {ok:true,bases:[]} : { ok: false, code: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT' }
  const promptBases: EmailPromptEvidenceBasis[] = []
  for (const basis of bases) {
    const promptText = (basis as EmailAtomicUnitEvidenceBasis & { promptText?: unknown }).promptText
    if (basis.sensitivity === 'sensitive' || basis.sensitivity === 'restricted') {
      return { ok: false, code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS' }
    }
    if (typeof promptText === 'string' && redactSensitiveText(promptText) !== promptText) {
      return { ok: false, code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS' }
    }
    if (typeof promptText !== 'string' || promptText.length === 0) {
      return { ok: false, code: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT' }
    }
    const isCleanBody =
      isEmailSemanticTextEvidenceBasis(basis)
    const isSubject =
      basis.evidence.kind === 'message_field' &&
      basis.evidence.fieldName === 'subject' &&
      basis.coordinateSpace === undefined &&
      basis.evidence.fieldHash === createHash('sha256').update(promptText).digest('hex')
    if (!isCleanBody && !isSubject) {
      return { ok: false, code: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT' }
    }
    promptBases.push({ ...basis, promptText })
  }
  return { ok: true, bases: promptBases }
}
