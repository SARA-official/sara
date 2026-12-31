import type { ObjectWikiFamilyVocabulary } from './ObjectWikiProjectionContracts'

/**
 * Company family vocabulary for the object wiki (plan item AU6.company-wiki, added 2026-10-08 by
 * owner order — the Atomic Units plan named initiative and contact as the first families and a
 * further family as a new vocabulary module, Wave-1 spec §3.3).
 *
 * Same universal grammar as the contact page — sections, states, citations, validation, rendering
 * and the encrypted projection store live in the shared modules and are not touched here. This
 * file carries only the words that are honest for an organisation.
 *
 * What a company page is fed by is NOT decided here: `KyselyObjectWikiParticipantThreadResolver`
 * resolves the threads the company's current contacts take part in (the contact fan-in, asked with
 * a second predicate), and the AU4 read adds the units whose subject is the company itself.
 *
 * The hints exist because that supply is correspondence. A thread unit that reaches this page is
 * there because somebody at the company took part in the conversation — not because the statement
 * is about the company. The writer is told so, in the same way the contact hints stop it from
 * inventing relationships.
 */
export const companyWikiProjection: ObjectWikiFamilyVocabulary =
  Object.freeze<ObjectWikiFamilyVocabulary>({
    object_type: 'company',
    content_schema: 'object_wiki.company.v1',
    subject_noun: { en: 'company (an organisation)', de: 'Firma (eine Organisation)' },
    prompt_hints: [
      'The subject is a company, not a person. Answer three things in this order: who the company is and how it relates to us (only what cited units state), who the people on its side are and what they are responsible for, and what the shared work currently looks like - from the units only.',
      'The units come from conversations that people of this company took part in. A unit that describes a person describes THAT person: name the person in the statement and never state a personal attribute as a property of the company.',
      'Do not infer the industry, size, ownership, contract status, or commercial relationship of the company when no cited unit states it.',
    ],
    section_emphasis: [
      'identity',
      'current',
      'relationships',
      'commitments',
      'open_loops',
      'decisions',
      'risks',
      'questions',
    ],
  })
