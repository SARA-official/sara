import type { ObjectWikiObjectType } from '@sara/contracts'

import { getObjectWikiProjectionRegistration } from '../registries/ObjectWikiProjectionRegistry'
import { companyWikiProjection } from './CompanyWikiProjection'
import { contactWikiProjection } from './ContactWikiProjection'
import { initiativeWikiProjection } from './InitiativeWikiProjection'
import { userWikiProjection } from './UserWikiProjection'
import type { ObjectWikiFamilyVocabulary } from './ObjectWikiProjectionContracts'

/**
 * Every page family's vocabulary, by object type — the one lookup the service asks.
 *
 * Its own module for the reason the other wiki modules were split: `ObjectWikiProjectionService`
 * sat at 599 of the <600 physical lines the semantic-memory architecture fence allows, and the
 * third family (company, plan item AU6.company-wiki) needed a third import there. It also replaces
 * a ternary — `contact ? contact : initiative` — that would have handed a company page the
 * initiative vocabulary without a compile error.
 *
 * The wire also names action-only subjects (such as tenant), so only registered page families
 * have a vocabulary. A page-family lookup must never silently use a different family.
 * The assertion below checks every configured vocabulary against its enabled registry schema.
 */
const vocabularies: Readonly<Partial<Record<ObjectWikiObjectType, ObjectWikiFamilyVocabulary>>> =
  Object.freeze({
    user: userWikiProjection,
    contact: contactWikiProjection,
    initiative: initiativeWikiProjection,
    company: companyWikiProjection,
  })

export function objectWikiVocabularyFor(
  objectType: ObjectWikiObjectType
): ObjectWikiFamilyVocabulary {
  const vocabulary = vocabularies[objectType]
  if (!vocabulary) throw new Error(`No enabled object wiki family for ${objectType}.`)
  return vocabulary
}

export function assertObjectWikiFamilyVocabularies(): void {
  for (const [objectType, vocabulary] of Object.entries(vocabularies)) {
    const registration = getObjectWikiProjectionRegistration(objectType as ObjectWikiObjectType)
    if (
      vocabulary.object_type !== objectType ||
      registration?.state !== 'enabled' ||
      registration.projection_schema !== vocabulary.content_schema
    ) {
      throw new Error(
        `Object wiki family ${objectType} disagrees with its projection registration.`
      )
    }
  }
}

assertObjectWikiFamilyVocabularies()
