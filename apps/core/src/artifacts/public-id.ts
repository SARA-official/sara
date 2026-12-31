/**
 * PPW-102 public identifiers (slice contract S1, identity contract §1):
 * `<prefix>_<22 characters>` from the Crockford-style alphabet below — lowercase a–z without
 * i/l/o, digits 2–8 (0/1/9 excluded, u kept, exactly the frozen alphabet string). CSPRNG via
 * rejection sampling, so every symbol is uniform and no prefix escapes into user text unmarked.
 *
 * DDL truth: only `artifact_instance.public_id` persists one of these (art_); the revision,
 * output and operation prefixes are reserved for reference-bearing surfaces the Train-13 tables
 * do not (yet) have a column for — the receipt therefore carries uuid references for those,
 * and these generators stay available for the follow-up that adds the public columns.
 */

import { randomBytes } from 'node:crypto'

export type PublicIdPrefix = 'art' | 'rev' | 'out' | 'op'

/** The frozen alphabet: Crockford base32 minus 0/1/9 and minus i/l/o (30 symbols). */
export const PUBLIC_ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz2345678'

export const PUBLIC_ID_BODY_LENGTH = 22

const ALPHABET_LENGTH = PUBLIC_ID_ALPHABET.length
// Rejection bound for uniform sampling: the largest multiple of 30 below 256.
const UNIFORM_BYTE_BOUND = 256 - (256 % ALPHABET_LENGTH)

/**
 * `prefix_` + 22 uniformly-sampled alphabet characters (~107 bits of entropy). Collisions are
 * handled by the caller: `UNIQUE (tenant_id, public_id)` with the identity-contract retry.
 */
export function generatePublicId(prefix: PublicIdPrefix): string {
  const body: string[] = []
  while (body.length < PUBLIC_ID_BODY_LENGTH) {
    for (const byte of randomBytes(PUBLIC_ID_BODY_LENGTH * 2)) {
      if (body.length >= PUBLIC_ID_BODY_LENGTH) break
      if (byte < UNIFORM_BYTE_BOUND) body.push(PUBLIC_ID_ALPHABET[byte % ALPHABET_LENGTH])
    }
  }
  return `${prefix}_${body.join('')}`
}
