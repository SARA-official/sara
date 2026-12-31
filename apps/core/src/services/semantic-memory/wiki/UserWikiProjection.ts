import type { ObjectWikiFamilyVocabulary } from './ObjectWikiProjectionContracts'

/** The existing private user object ("Du"), narrated by the canonical wiki runner (1.50). */
export const userWikiProjection: ObjectWikiFamilyVocabulary =
  Object.freeze<ObjectWikiFamilyVocabulary>({
    object_type: 'user',
    content_schema: 'object_wiki.user.v1',
    subject_noun: { en: 'you (the authenticated user)', de: 'Du (der angemeldete Nutzer)' },
    prompt_hints: [
      'This page describes the authenticated user, not a contact with a similar name. Use only the supplied units whose subject is this user.',
      'Keep the stored kinds distinct: facts and rules are not preferences. Do not turn questions, assistant replies, pasted agent text, or statements about other people into facts spoken by the user.',
      'Write the readable profile in German. Preserve literal source quotations in their original language. A resolved value and its literal sources are different: narrate only what their actual support and confirmation state establish.',
      'Preserve dates, validity, contradictions and unconfirmed status. Never present an inferred or unconfirmed statement as confirmed by the user. Family facts describe what the user said about their own context, not a biography of a separately inferred contact.',
    ],
    section_emphasis: ['identity', 'current', 'relationships', 'commitments', 'decisions', 'open_loops', 'risks', 'questions'],
  })
