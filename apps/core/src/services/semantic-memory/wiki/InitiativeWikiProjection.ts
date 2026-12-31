import type { ObjectWikiFamilyVocabulary } from './ObjectWikiProjectionContracts'

/**
 * Initiative family vocabulary for the object wiki. Same universal grammar as the contact page;
 * the words are those of a piece of work: goals and constraints first, then decisions, then what
 * blocks it. Nothing here changes validation or rendering.
 */
export const initiativeWikiProjection: ObjectWikiFamilyVocabulary =
  Object.freeze<ObjectWikiFamilyVocabulary>({
    object_type: 'initiative',
    content_schema: 'object_wiki.initiative.v1',
    subject_noun: { en: 'initiative (a piece of work)', de: 'Initiative (ein Vorhaben)' },
    prompt_hints: [
      'The subject is an initiative. State its current goals, constraints, and status, the decisions taken, the commitments made, and the blockers, risks, and open questions, from the units only.',
      'Do not infer deadlines, owners, or outcomes that no cited unit states.',
    ],
    section_emphasis: [
      'current',
      'decisions',
      'commitments',
      'risks',
      'open_loops',
      'questions',
      'relationships',
    ],
  })
