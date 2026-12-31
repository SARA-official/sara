import { describe, expect, it } from 'vitest'

import {
  planEmailAtomicUnitLinks,
  type EmailAtomicUnitLinkPlanInput,
} from './EmailAtomicUnitLinkPlan'

const scope = { tenantId: 'tenant', workspaceKey: 'workspace', unitId: 'unit' }
const nora = { addressNorm: 'nora@example.invalid', canonicalContactObjectRefIds: ['contact-nora'] }
const input = (
  overrides: Partial<EmailAtomicUnitLinkPlanInput> = {}
): EmailAtomicUnitLinkPlanInput => ({
  ...scope,
  evidence: [],
  participants: [],
  ...overrides,
})
const role = (value: EmailAtomicUnitLinkPlanInput, name: string) =>
  planEmailAtomicUnitLinks(value).filter((row) => row.role === name)

describe('EmailAtomicUnitLinkPlan', () => {
  it('1.28 link thread keeps the canonical source thread', () => {
    expect(role(input({ evidence: [{ threadObjectRefId: 'thread' }] }), 'thread')).toEqual([
      { ...scope, role: 'thread', objectRefId: 'thread' },
    ])
  })

  it('1.28 link thread does not invent a thread from the message', () => {
    expect(role(input({ evidence: [{ emailObjectRefId: 'mail' }] }), 'thread')).toEqual([])
  })

  it('1.28 link email keeps the exact evidence mail', () => {
    expect(role(input({ evidence: [{ emailObjectRefId: 'mail' }] }), 'email')).toEqual([
      { ...scope, role: 'email', objectRefId: 'mail' },
    ])
  })

  it('1.28 link email does not label an attachment as a mail', () => {
    expect(role(input({ evidence: [{ attachmentObjectRefId: 'attachment' }] }), 'email')).toEqual(
      []
    )
  })

  it('1.28 link attachment keeps the exact evidence attachment', () => {
    expect(
      role(input({ evidence: [{ attachmentObjectRefId: 'attachment' }] }), 'attachment')
    ).toEqual([{ ...scope, role: 'attachment', objectRefId: 'attachment' }])
  })

  it('1.28 link attachment does not infer an attachment from a message', () => {
    expect(role(input({ evidence: [{ emailObjectRefId: 'mail' }] }), 'attachment')).toEqual([])
  })

  it('1.28 link author uses exactly one canonical contact for the normalized sender address', () => {
    expect(
      role(
        input({
          evidence: [{ senderAddressNorm: ' Nora@Example.Invalid ' }],
          participants: [nora],
        }),
        'author'
      )
    ).toEqual([{ ...scope, role: 'author', objectRefId: 'contact-nora' }])
  })

  it('1.28 link author with two contacts retains the address rather than picking a contact', () => {
    expect(
      role(
        input({
          evidence: [{ senderAddressNorm: nora.addressNorm }],
          participants: [
            nora,
            { addressNorm: nora.addressNorm, canonicalContactObjectRefIds: ['contact-other'] },
          ],
        }),
        'author'
      )
    ).toEqual([{ ...scope, role: 'author', participantEmailNorm: nora.addressNorm }])
  })

  it('1.28 link author without a contact retains the sender address', () => {
    expect(role(input({ evidence: [{ senderAddressNorm: nora.addressNorm }] }), 'author')).toEqual([
      { ...scope, role: 'author', participantEmailNorm: nora.addressNorm },
    ])
  })

  it('1.28 link author sent by Fabian uses the trusted user ref instead of a sender contact', () => {
    expect(
      role(
        input({
          evidence: [{ senderAddressNorm: nora.addressNorm, senderUserObjectRefId: 'user' }],
          participants: [nora],
        }),
        'author'
      )
    ).toEqual([{ ...scope, role: 'author', objectRefId: 'user' }])
  })

  it('1.28 link author never treats an invalid sender or recipient contact as the author', () => {
    expect(
      role(
        input({ evidence: [{ senderAddressNorm: 'Name Only' }], participants: [nora] }),
        'author'
      )
    ).toEqual([])
  })

  it('1.28 link about uses the recorded canonical contact subject', () => {
    expect(
      role(
        input({ subject: { objectRefId: 'contact-nora', objectType: 'contact', name: 'Nora' } }),
        'about'
      )
    ).toEqual([{ ...scope, role: 'about', objectRefId: 'contact-nora' }])
  })

  it('1.28 link about uses an exact subject address and preserves an unbound address', () => {
    expect(
      role(
        input({ subject: { addressNorm: ' Nora@Example.Invalid ' }, participants: [nora] }),
        'about'
      )
    ).toEqual([{ ...scope, role: 'about', objectRefId: 'contact-nora' }])
    expect(
      role(
        input({ subject: { addressNorm: 'other@example.invalid' }, participants: [nora] }),
        'about'
      )
    ).toEqual([{ ...scope, role: 'about', participantEmailNorm: 'other@example.invalid' }])
  })

  it('1.28 link about name without address gives zero about links even with a sender contact', () => {
    expect(
      role(
        input({
          evidence: [{ senderAddressNorm: nora.addressNorm }],
          participants: [nora],
          subject: { name: 'Nora' },
        }),
        'about'
      )
    ).toEqual([])
  })

  it('1.28 link about never accepts an untyped source object as a contact subject', () => {
    expect(role(input({ subject: { objectRefId: 'thread' } }), 'about')).toEqual([])
  })

  it('1.28 link about the owner uses the recorded user subject', () => {
    expect(role(input({ subject: { objectRefId: 'user', objectType: 'user' } }), 'about')).toEqual([
      { ...scope, role: 'about', objectRefId: 'user' },
    ])
  })

  it('1.28 link company uses only saved associations for linked contacts', () => {
    const contactCompanies = [
      { contactObjectRefId: 'contact-nora', companyObjectRefId: 'company' },
      { contactObjectRefId: 'contact-unrelated', companyObjectRefId: 'unrelated-company' },
    ]
    expect(
      role(
        input({
          subject: { objectRefId: 'contact-nora', objectType: 'contact' },
          contactCompanies,
        }),
        'company'
      )
    ).toEqual([{ ...scope, role: 'company', objectRefId: 'company' }])
    expect(
      role(
        input({
          evidence: [{ senderAddressNorm: nora.addressNorm }],
          participants: [nora],
          contactCompanies,
        }),
        'company'
      )
    ).toEqual([{ ...scope, role: 'company', objectRefId: 'company' }])
  })

  it('1.28 link company domain without a saved association gives zero company links', () => {
    expect(
      role(
        input({ evidence: [{ senderAddressNorm: nora.addressNorm }], participants: [nora] }),
        'company'
      )
    ).toEqual([])
  })

  it('1.28 link company does not use an ambiguous contact assignment', () => {
    expect(
      role(
        input({
          evidence: [{ senderAddressNorm: nora.addressNorm }],
          participants: [
            { ...nora, canonicalContactObjectRefIds: ['contact-nora', 'contact-other'] },
          ],
          contactCompanies: [{ contactObjectRefId: 'contact-nora', companyObjectRefId: 'company' }],
        }),
        'company'
      )
    ).toEqual([])
  })

  it('1.28 link deduplicates repeated evidence and repeated canonical identity rows without mutating input', () => {
    const value = input({
      evidence: [
        {
          threadObjectRefId: 'thread',
          emailObjectRefId: 'mail',
          senderAddressNorm: nora.addressNorm,
        },
        {
          threadObjectRefId: 'thread',
          emailObjectRefId: 'mail',
          senderAddressNorm: nora.addressNorm,
        },
      ],
      participants: [nora, nora],
      subject: { objectRefId: 'contact-nora', objectType: 'contact' },
    })
    const original = structuredClone(value)
    expect(planEmailAtomicUnitLinks(value)).toEqual([
      { ...scope, role: 'thread', objectRefId: 'thread' },
      { ...scope, role: 'email', objectRefId: 'mail' },
      { ...scope, role: 'author', objectRefId: 'contact-nora' },
      { ...scope, role: 'about', objectRefId: 'contact-nora' },
    ])
    expect(value).toEqual(original)
  })
})
