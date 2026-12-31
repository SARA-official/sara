import { z } from 'zod'

/** Gäste: accounts that act for somebody else (`/api/guests`). */
export const GuestMailSchema = z.enum(['never', 'own_addresses', 'all'])
export type GuestMail = z.infer<typeof GuestMailSchema>
export const GuestSeesSchema = z.enum(['main_user', 'shared'])
export type GuestSees = z.infer<typeof GuestSeesSchema>

export const GuestCreateSchema = z.object({ agent_id: z.string().uuid() }).strict()
export const GuestUpdateSchema = z.object({
  active: z.boolean().optional(),
  sees: GuestSeesSchema.optional(),
  send_mail: GuestMailSchema.optional(),
  decide: z.boolean().optional(),
  /** The key also opens SARA from outside the server. */
  external_login: z.boolean().optional(),
}).strict()
  .refine((value) => Object.values(value).some((field) => field !== undefined))
export type GuestUpdateInput = z.infer<typeof GuestUpdateSchema>

export interface Guest {
  id: string
  active: boolean
  sees: GuestSees
  send_mail: GuestMail
  decide: boolean
  external_login: boolean
  /** `null`: he has no key, so nobody can sign in as him. */
  key_created_at: string | null
  /** His present key lies ready on SARA's server, where his program reads it. */
  key_on_server: boolean
  last_sign_in: { at: string; origin: 'server' | 'outside'; address: string | null } | null
  updated_at: string
}
/** An employee with an external program and his access, if he has one. */
export interface GuestEmployee {
  agent_id: string
  name: string
  /** Name of his key file and of `SARA_GUEST`; fixed for the employees SARA knows, whatever they are called. */
  file: string
  guest: Guest | null
  /** Only the user who gave the access changes it. */
  mine: boolean
}
export interface GuestList { items: GuestEmployee[] }
/**
 * After a new key. `key` is the one answer that carries it, and it cannot be shown again; null: SARA
 * has put it on its own server (`guest.key_on_server`), so nobody has to see it.
 */
export interface GuestKey { guest: Guest; key: string | null }

/** "Qwen Code (ds)" is `qwen-code-ds`. */
export const guestFileName = (name: string) =>
  name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9 ()_-]/gu, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '')

/**
 * `POST /api/guest-session` with `Authorization: Bearer <key>`: the key for a session of the auth
 * server, the same on the server and from outside. Renewed by asking again.
 */
export const GUEST_SESSION_ENDPOINT = '/api/guest-session'

/** Something a guest has written, for the main user to read. */
export interface GuestContentItem {
  kind: 'chat' | 'note' | 'task' | 'comment'
  id: string
  title: string
  at: string
  text: string | null
}
export interface GuestContent { items: GuestContentItem[]; next_cursor: string | null }
