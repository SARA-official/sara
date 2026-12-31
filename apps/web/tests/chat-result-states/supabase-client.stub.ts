/**
 * The visual fixture has no authenticated user or API. The real browser Supabase module validates
 * build-time credentials during module evaluation, so alias both fixture import spellings to this
 * stub. Any accidental auth/network use still fails loudly instead of inventing a session.
 */
function unexpectedSupabaseUse(): never {
  throw new Error('Supabase auth is unavailable in the chat-result-states fixture.')
}

export const supabase = unexpectedSupabaseUse
export const getSupabaseClient = unexpectedSupabaseUse
export const createClient = unexpectedSupabaseUse
