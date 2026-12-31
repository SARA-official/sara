import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import type { EmailAtomicUnitEvidenceBasis } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import { selectEmailAtomicUnitSemanticPromptBases } from './EmailAtomicUnitSemanticPromptBasis'

const TENANT = '11111111-1111-4111-8111-111111111111'
const HASH = 'a'.repeat(64)

describe('selectEmailAtomicUnitSemanticPromptBases', () => {
  it('returns only normal clean-body text spans', () => {
    const basis = textBasis()
    expect(selectEmailAtomicUnitSemanticPromptBases([basis])).toEqual({
      ok: true,
      bases: [basis],
    })
  })

  it('preserves exact subject bytes alongside clean-body evidence', () => {
    const subject = subjectBasis()
    expect(selectEmailAtomicUnitSemanticPromptBases([subject, textBasis()])).toEqual({
      ok: true,
      bases: [subject, textBasis()],
    })
  })

  it.each(['hash', 'field', 'coordinates'] as const)('rejects forged subject %s', (kind) => {
    const basis = subjectBasis()
    if (basis.evidence.kind !== 'message_field') throw new Error('Expected subject')
    const forged =
      kind === 'hash'
        ? { ...basis, evidence: { ...basis.evidence, fieldHash: HASH } }
        : kind === 'field'
          ? { ...basis, evidence: { ...basis.evidence, fieldName: 'body' } }
          : { ...basis, coordinateSpace: 'clean_body' }
    expect(
      selectEmailAtomicUnitSemanticPromptBases([forged as EmailAtomicUnitEvidenceBasis])
    ).toEqual({
      ok: false,
      code: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT',
    })
  })

  it.each(['sensitive', 'restricted'] as const)('rejects %s subject evidence', (sensitivity) => {
    expect(selectEmailAtomicUnitSemanticPromptBases([{ ...subjectBasis(), sensitivity }])).toEqual({
      ok: false,
      code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS',
    })
  })

  it.each(['sensitive', 'restricted'] as const)('rejects %s bases', (sensitivity) => {
    expect(selectEmailAtomicUnitSemanticPromptBases([{ ...textBasis(), sensitivity }])).toEqual({
      ok: false,
      code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS',
    })
  })

  it('rejects text changed by the credential redactor', () => {
    expect(
      selectEmailAtomicUnitSemanticPromptBases([
        { ...textBasis(), promptText: 'Authorization: Bearer secret-value' },
      ])
    ).toEqual({ ok: false, code: 'EMAIL_EXTRACTION_SENSITIVE_BASIS' })
  })

  it('rejects missing, raw, or non-span prompt evidence', () => {
    expect(selectEmailAtomicUnitSemanticPromptBases([])).toEqual({
      ok: false,
      code: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT',
    })
    expect(
      selectEmailAtomicUnitSemanticPromptBases([{ ...textBasis(), coordinateSpace: 'raw_body' }])
    ).toEqual({ ok: false, code: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT' })
  })
})

function textBasis(): EmailAtomicUnitEvidenceBasis {
  return {
    evidence: {
      kind: 'text_span',
      messageRef: { tenant_id: TENANT, object_type: 'email_message', object_id: TENANT },
      segmentRef: { tenant_id: TENANT, object_type: 'source_text_segment', object_id: TENANT },
      startOffset: 0,
      endOffset: 8,
      sourceHash: HASH,
    },
    authorship: {
      kind: 'authored',
      sourceActorRef: `email-participant:sha256:${HASH}`,
      attributedParticipantRef: null,
    },
    sourceVersions: [],
    sensitivity: 'normal',
    promptText: 'Proceed.',
    coordinateSpace: 'clean_body',
  }
}

function subjectBasis(): EmailAtomicUnitEvidenceBasis {
  const promptText = '  The release is approved.  '
  return {
    ...textBasis(),
    coordinateSpace: undefined,
    promptText,
    evidence: {
      kind: 'message_field',
      messageRef: { tenant_id: TENANT, object_type: 'email_message', object_id: TENANT },
      fieldName: 'subject',
      fieldHash: createHash('sha256').update(promptText).digest('hex'),
      sourceHash: HASH,
    },
  }
}

function speakerBasis():EmailAtomicUnitEvidenceBasis {
 const original=textBasis(),text='Ben agrees 👩 with the schedule.'
 if(original.evidence.kind!=='text_span')throw new Error('fixture')
 return {...original,promptText:text,coordinateSpace:'speaker_view',speaker:{kind:'inline_reply',authorEmail:'ben@reply.invalid',authorName:'Ben',confidence:'high'},
  evidence:{...original.evidence,segmentRef:{...original.evidence.segmentRef,object_type:'email_message_segment'},endOffset:text.length}}
}
it('accepts full UTF16 own/inline speaker spans and rejects quote/signature/low/unknown authors',()=>{
 const basis=speakerBasis()
 expect(selectEmailAtomicUnitSemanticPromptBases([basis])).toEqual({ok:true,bases:[basis]})
 for(const speaker of [{...basis.speaker!,kind:'quoted' as const},{...basis.speaker!,kind:'signature' as const},
  {...basis.speaker!,confidence:'low' as const},{...basis.speaker!,authorEmail:null}])
  expect(selectEmailAtomicUnitSemanticPromptBases([{...basis,speaker}])).toEqual({ok:false,code:'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'})
 if(basis.evidence.kind!=='text_span')throw new Error('fixture')
 expect(selectEmailAtomicUnitSemanticPromptBases([{...basis,evidence:{...basis.evidence,endOffset:basis.promptText!.length-1}}]).ok).toBe(false)
 expect(selectEmailAtomicUnitSemanticPromptBases([{...basis,coordinateSpace:'raw_body'}]).ok).toBe(false)
})
it('blocks sensitive quote/signature context including hidden href values without truncation',()=>{
 const basis=speakerBasis()
 expect(selectEmailAtomicUnitSemanticPromptBases([basis],[{text:'Authorization: Bearer syntheticSecret12345'}])).toEqual({ok:false,code:'EMAIL_EXTRACTION_SENSITIVE_BASIS'})
 expect(selectEmailAtomicUnitSemanticPromptBases([basis],[{text:'Link label',links:[{url:'https://access.invalid?api_key=syntheticSecret12345'}]}])).toEqual({ok:false,code:'EMAIL_EXTRACTION_SENSITIVE_BASIS'})
})

it('allows zero AU bases only for canonical native contact sources, never quote-only context',()=>{
 const contact={mailId:TENANT,mailDate:'2026-11-04T00:00:00Z',objectRefId:TENANT,sourceHash:HASH,sourceVersion:'1',
  direction:'inbound' as const,senderAddress:'ben@reply.invalid',recipientAddresses:['alice@work.invalid'],untrustedText:'Regards\nBen\nPhone +43 555 0123'}
 expect(selectEmailAtomicUnitSemanticPromptBases([],[],[contact])).toEqual({ok:true,bases:[]})
 expect(selectEmailAtomicUnitSemanticPromptBases([],[{text:contact.untrustedText}])).toEqual({ok:false,code:'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'})
 expect(selectEmailAtomicUnitSemanticPromptBases([],[],[{...contact,sourceHash:''}])).toEqual({ok:false,code:'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'})
 expect(selectEmailAtomicUnitSemanticPromptBases([],[],[{...contact,untrustedText:'Authorization: Bearer syntheticSecret12345'}])).toEqual({ok:false,code:'EMAIL_EXTRACTION_SENSITIVE_BASIS'})
})
