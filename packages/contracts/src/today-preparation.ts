import { z } from 'zod'

/** "Heute im Hintergrund vorbereiten": for whom (`/api/settings/today-preparation`). */
export const TODAY_PREPARATION_KEY = 'today.background_preparation'

const members = z.record(z.string().uuid(), z.boolean())
/** As stored in `tenant_settings`: only members with an entry of their own, and the default for the others. */
export const TodayPreparationValueSchema = z.object({ new_members: z.boolean(), members }).strict()
export type TodayPreparationValue = z.infer<typeof TodayPreparationValueSchema>

export const TodayPreparationUpdateSchema = z.object({
  new_members: z.boolean().optional(),
  members: members.optional(),
  /** The state the administrator saw; an older one is refused. */
  expected_revision: z.number().int().nonnegative(),
}).strict().refine((value) => value.new_members !== undefined || Object.keys(value.members ?? {}).length > 0)
export type TodayPreparationUpdate = z.infer<typeof TodayPreparationUpdateSchema>

export interface TodayPreparationMember {
  user_id: string
  name: string
  email: string | null
  test_account: boolean
  /** "Heute" is kept ready for him in the background. */
  prepared: boolean
}
/** Every real member; guests and AI employees never appear. */
export interface TodayPreparation {
  new_members: boolean
  members: TodayPreparationMember[]
  revision: number
}
