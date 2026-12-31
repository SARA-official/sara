'use client'

import * as React from 'react'

import type { CurrentUserProfile } from '@/lib/current-user-profile'

/**
 * The reader's given name, for the entry headline.
 *
 * Flow A greets by first name, so the entry pane needs one word, not an identity.
 *
 * **Where the word comes from, measured.** There are two name-shaped sources in the product and
 * they do not agree:
 *
 * 1. `useAuth().user.user_metadata` — the Supabase session's untyped `full_name` / `display_name`.
 *    Whatever the signup flow happened to stamp on the account, never revised afterwards.
 * 2. `GET /api/user/profile` → the `user_profiles` row: `first_name`, `last_name`, `display_name`,
 *    `full_name`. This is the row the account page writes, so it is the only place a reader can
 *    correct their own name, and it is therefore the authoritative one.
 *
 * The shell fetches (2) once and publishes the resolved word through `ReaderGivenNameContext`;
 * `useReaderGivenName` reads it and falls back to (1) when no shell is mounted or the profile
 * carries no usable name. A surface mirrors this by calling `useReaderGivenName(user)` — that is
 * the whole recipe, and `features/start` needs nothing else.
 *
 * Three things are deliberately not done here:
 *
 * - **The email is never used, and neither is a name that is only the email.** Core synthesises a
 *   missing profile as `full_name = display_name = email.split('@')[0]`
 *   (`apps/core/src/routes/user.ts` `defaultUserProfile`), and signup flows stamp the same login
 *   word into `user_metadata`. That is how an `office@…` account came to be greeted as "office".
 *   A `full_name` / `display_name` whose *whole* value is the login word is a login wearing a
 *   name's clothes, so it is rejected. The comparison is deliberately against the whole field:
 *   "Erika Muster" on a `erika@…` address is a real name and survives. `first_name` is a
 *   structured field the reader typed, and it is honoured even when it matches the login.
 * - **Nothing is title-cased or repaired.** A name is returned exactly as the reader wrote it, or
 *   not at all.
 * - **No fetch is started from the greeting.** The screen renders from what the shell already has;
 *   with nothing to greet, the pane asks the unaddressed question, which is a correct sentence.
 */

export interface ReaderIdentity {
  email?: string | null
  user_metadata?: {
    full_name?: unknown
    display_name?: unknown
  } | null
}

/** The `user_profiles` row shape this module reads. Every field arrives as untyped transport. */
export type ReaderProfile = CurrentUserProfile

function firstWord(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null
  const [word] = candidate.trim().split(/\s+/u)
  return word || null
}

function trimmed(candidate: unknown): string | null {
  if (typeof candidate !== 'string') return null
  return candidate.trim() || null
}

/** The local part of an email address, lowercased — the word core uses as a placeholder name. */
function loginWord(email: unknown): string | null {
  const address = trimmed(email)
  if (!address) return null
  const [local] = address.split('@')
  return local ? local.toLowerCase() : null
}

/**
 * The field's value unless the field *is* the login word.
 *
 * The comparison is against the whole field, never against its first word: "Erika Muster" on a
 * `erika@…` address is a real name that happens to start with the login, while a field whose
 * entire content is `office` on `office@…` is the placeholder core and signup both synthesise.
 */
function rejectLogin(candidate: unknown, login: string | null): string | null {
  const value = trimmed(candidate)
  if (!value || !login) return value
  return value.toLowerCase() === login ? null : value
}

/**
 * The first word of the authoritative profile name, or `null` when it carries none.
 *
 * `first_name` wins because it is the only field that means "given name" rather than "some name".
 */
export function resolveProfileGivenName(
  profile: ReaderProfile | null | undefined,
  email?: string | null
): string | null {
  if (!profile) return null
  const login = loginWord(email ?? profile.email)
  return (
    firstWord(profile.first_name) ??
    firstWord(rejectLogin(profile.display_name, login)) ??
    firstWord(rejectLogin(profile.full_name, login))
  )
}

/**
 * The first word of whichever name the session carries, or `null` when it carries none.
 */
export function resolveReaderGivenName(user: ReaderIdentity | null | undefined): string | null {
  const metadata = user?.user_metadata
  if (!metadata) return null
  const login = loginWord(user?.email)
  return (
    firstWord(rejectLogin(metadata.full_name, login)) ??
    firstWord(rejectLogin(metadata.display_name, login))
  )
}

/**
 * The reader's whole name for an identity row (the sidebar profile row), or `null`.
 *
 * Same precedence and the same login guard as the greeting, but whole rather than first-word: the
 * row names a user, the headline addresses one. Keeping both in this module is what stops the
 * two surfaces drifting apart again.
 */
export function resolveReaderDisplayName(
  profile: ReaderProfile | null | undefined,
  user: ReaderIdentity | null | undefined
): string | null {
  const login = loginWord(user?.email ?? profile?.email)
  const structured =
    [trimmed(profile?.first_name), trimmed(profile?.last_name)].filter(Boolean).join(' ') || null
  return (
    rejectLogin(profile?.display_name, login) ??
    structured ??
    rejectLogin(profile?.full_name, login) ??
    rejectLogin(user?.user_metadata?.full_name, login) ??
    rejectLogin(user?.user_metadata?.display_name, login)
  )
}

/**
 * The shell's answer, published downwards, with a sentinel that distinguishes a genuinely
 * shell-less consumer from a mounted shell whose profile is pending.
 *
 * `null` is a meaningful provided value: the shell has no authoritative name yet, so the entry
 * pane must remain unaddressed. Only the sentinel permits the legacy session-metadata fallback
 * used by isolated previews and tests that mount the feature without the application shell.
 * The context lives here because `features/**` may not import `components/**`; the shell owns the
 * fetch, this module owns the meaning, and the dependency points in the permitted direction.
 */
export const READER_GIVEN_NAME_UNPROVIDED = Symbol('reader-given-name-unprovided')

type ReaderGivenNameContextValue = string | null | typeof READER_GIVEN_NAME_UNPROVIDED

export const ReaderGivenNameContext = React.createContext<ReaderGivenNameContextValue>(
  READER_GIVEN_NAME_UNPROVIDED
)

/**
 * The word to greet the reader with: the shell's authoritative answer, else the session metadata.
 *
 * Outside the shell (previews, tests, a route mounted on its own) the context is absent and the
 * metadata derivation stands, which is exactly the previous behaviour.
 */
export function useReaderGivenName(user: ReaderIdentity | null | undefined): string | null {
  const provided = React.useContext(ReaderGivenNameContext)
  return provided === READER_GIVEN_NAME_UNPROVIDED ? resolveReaderGivenName(user) : provided
}
