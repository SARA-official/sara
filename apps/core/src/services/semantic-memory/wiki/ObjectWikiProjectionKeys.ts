/**
 * The two identifiers `ObjectWikiIdentity` hashes and `ObjectWikiProjectionContracts` declares
 * around. They live here so the hashing module and the contracts module do not import each other.
 */
export const OBJECT_WIKI_INPUT_FINGERPRINT_SCHEMA = 'sara.object-wiki-input.v1' as const
export const OBJECT_WIKI_PROJECTION_TYPE = 'object_wiki' as const
