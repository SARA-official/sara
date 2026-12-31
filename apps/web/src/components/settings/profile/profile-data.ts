/**
 * Data shape of Settings → Profile.
 *
 * The page edits three stores that already exist:
 *  - the `user_profiles` row behind `GET/PATCH /api/user/profile`,
 *  - the `user_preferences` columns behind `GET/PATCH /api/user/preferences`,
 *  - the `profile` namespace inside `user_preferences.additional_preferences`, which holds the
 *    profile fields that have no column (link labels, education, sources, spending limit,
 *    working hours).
 *
 * Everything here is a pure read/write mapping between those stores and one flat form.
 */

export interface ProfileLink {
  label: string
  url: string
}

export interface ProfileEducationEntry {
  institution: string
  degree: string
  field: string
  start_year: string
  end_year: string
  notes: string
}

export interface ProfileHolidays {
  regions: string[]
  set_by: 'user'
  updated_at: string
}

export interface ProfileForm {
  // user_profiles row
  full_name: string
  first_name: string
  last_name: string
  display_name: string
  gender: string
  title_before: string
  title_after: string
  birthday: string
  bio: string
  language: string
  timezone: string
  secondary_languages: string[]
  base_communication_tone: string
  default_signature_template: string
  paragraph_spacing: 'none' | 'small' | 'large'
  global_ai_autonomy_preference: string
  personal_risk_tolerance: string
  core_competencies: string[]
  personal_values: string[]
  key_achievements: string
  personal_mission_statement: string
  long_term_vision: string
  public_bio_short: string
  public_bio_long: string
  personal_website: string
  linkedin_profile_url: string
  public_speaking_media_presence: boolean
  // additional_preferences.profile
  other_links: ProfileLink[]
  education_entries: ProfileEducationEntry[]
  other_sources: ProfileLink[]
  max_ai_financial_approval_limit: number | null
  max_ai_financial_approval_currency: string
  holidays: ProfileHolidays | null
  working_days: number[]
  working_from: string
  working_to: string
  // user_preferences columns
  auto_archive_completed_tasks: boolean
  show_weekends: boolean
  week_start_day: string
  task_reminder_hours: number
}

export type ProfileFormKey = keyof ProfileForm
export type ProfileSaveScope = 'profile' | 'preferences'

const PREFERENCE_KEYS: ReadonlySet<ProfileFormKey> = new Set<ProfileFormKey>([
  'other_links',
  'education_entries',
  'other_sources',
  'max_ai_financial_approval_limit',
  'max_ai_financial_approval_currency',
  'holidays',
  'working_days',
  'working_from',
  'working_to',
  'auto_archive_completed_tasks',
  'show_weekends',
  'week_start_day',
  'task_reminder_hours',
])

/** Which store(s) a form key is written to. Link URLs live on the row, their labels in the bag. */
export function saveScopesFor(key: ProfileFormKey): ProfileSaveScope[] {
  if (key === 'other_links') return ['profile', 'preferences']
  return PREFERENCE_KEYS.has(key) ? ['preferences'] : ['profile']
}

export const SPENDING_CURRENCIES = ['EUR', 'CHF', 'USD', 'GBP'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function textList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
}

function linkList(value: unknown): ProfileLink[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item): ProfileLink => {
      if (typeof item === 'string') return { label: '', url: item }
      if (isRecord(item)) return { label: text(item.label), url: text(item.url) }
      return { label: '', url: '' }
    })
    .filter((item) => item.label.trim().length > 0 || item.url.trim().length > 0)
}

function educationList(value: unknown): ProfileEducationEntry[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item): ProfileEducationEntry => {
      const entry = isRecord(item) ? item : {}
      return {
        institution: text(entry.institution),
        degree: text(entry.degree),
        field: text(entry.field),
        start_year: text(entry.start_year),
        end_year: text(entry.end_year),
        notes: text(entry.notes),
      }
    })
    .filter((entry) => Object.values(entry).some((part) => part.trim().length > 0))
}

function isClockTime(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(value)
}

function padClockTime(value: string): string {
  const [hours, minutes] = value.split(':')
  return `${hours.padStart(2, '0')}:${minutes}`
}

/**
 * Working hours used to be one free-text line ("Mon-Fri 08:30-17:30"). The times are read out of
 * such a line; the days only when it names the Monday-to-Friday range, because anything else
 * cannot be recovered reliably and must not be guessed.
 */
function readWorkingHours(bag: Record<string, unknown>): {
  days: number[]
  from: string
  to: string
} {
  const structured = bag.working_hours
  if (isRecord(structured)) {
    return {
      days: Array.isArray(structured.days)
        ? structured.days.filter(
            (day): day is number => typeof day === 'number' && day >= 0 && day <= 6
          )
        : [],
      from: isClockTime(structured.from) ? structured.from : '',
      to: isClockTime(structured.to) ? structured.to : '',
    }
  }

  const legacy = text(bag.default_working_hours)
  const times = /(\d{1,2}:\d{2})\s*[-–]\s*(\d{1,2}:\d{2})/u.exec(legacy)
  const from = times ? padClockTime(times[1]) : ''
  const to = times ? padClockTime(times[2]) : ''
  return {
    days: /\bmo\w*\s*[-–]\s*fr/iu.test(legacy) ? [1, 2, 3, 4, 5] : [],
    from: isClockTime(from) ? from : '',
    to: isClockTime(to) ? to : '',
  }
}

/** The `profile` namespace of an `additional_preferences` bag, or an empty record. */
export function readProfileBag(additionalPreferences: unknown): Record<string, unknown> {
  if (!isRecord(additionalPreferences)) return {}
  return isRecord(additionalPreferences.profile) ? additionalPreferences.profile : {}
}

export function buildProfileForm(profileRow: unknown, preferencesRow: unknown): ProfileForm {
  const row = isRecord(profileRow) ? profileRow : {}
  const preferences = isRecord(preferencesRow) ? preferencesRow : {}
  const bag = readProfileBag(preferences.additional_preferences)
  const workingHours = readWorkingHours(bag)
  const labelledLinks = linkList(bag.other_links)
  const reminderHours = preferences.task_reminder_hours

  return {
    full_name: text(row.full_name),
    first_name: text(row.first_name),
    last_name: text(row.last_name),
    display_name: text(row.display_name),
    gender: text(row.gender),
    title_before: text(row.title_before),
    title_after: text(row.title_after),
    birthday: text(row.birthday),
    bio: text(row.bio),
    language: text(row.language) || 'en',
    timezone: text(row.timezone) || 'UTC',
    secondary_languages: textList(row.secondary_languages),
    base_communication_tone: text(row.base_communication_tone),
    default_signature_template: text(row.default_signature_template),
    paragraph_spacing: row.paragraph_spacing === 'none' || row.paragraph_spacing === 'large' ? row.paragraph_spacing : 'small',
    global_ai_autonomy_preference: text(row.global_ai_autonomy_preference),
    personal_risk_tolerance: text(row.personal_risk_tolerance),
    core_competencies: textList(row.core_competencies),
    personal_values: textList(row.personal_values),
    key_achievements: text(row.key_achievements),
    personal_mission_statement: text(row.personal_mission_statement),
    long_term_vision: text(row.long_term_vision),
    public_bio_short: text(row.public_bio_short),
    public_bio_long: text(row.public_bio_long),
    personal_website: text(row.personal_website),
    linkedin_profile_url: text(row.linkedin_profile_url),
    public_speaking_media_presence: row.public_speaking_media_presence === true,
    other_links: labelledLinks.length > 0 ? labelledLinks : linkList(row.other_personal_links),
    education_entries: educationList(bag.education_entries),
    other_sources: linkList(bag.other_sources),
    max_ai_financial_approval_limit:
      typeof bag.max_ai_financial_approval_limit === 'number' &&
      Number.isFinite(bag.max_ai_financial_approval_limit)
        ? bag.max_ai_financial_approval_limit
        : null,
    max_ai_financial_approval_currency: text(bag.max_ai_financial_approval_currency) || 'EUR',
    holidays:
      isRecord(bag.holidays) && Array.isArray(bag.holidays.regions)
        ? {
            regions: textList(bag.holidays.regions),
            set_by: 'user',
            updated_at: text(bag.holidays.updated_at),
          }
        : null,
    working_days: workingHours.days,
    working_from: workingHours.from,
    working_to: workingHours.to,
    auto_archive_completed_tasks: preferences.auto_archive_completed_tasks === true,
    show_weekends: preferences.show_weekends !== false,
    week_start_day: text(preferences.week_start_day) || 'monday',
    task_reminder_hours:
      typeof reminderHours === 'number' && Number.isFinite(reminderHours) ? reminderHours : 24,
  }
}

const nullable = (value: string): string | null => (value.trim().length > 0 ? value : null)

/** Body of `PATCH /api/user/profile`. The avatar has its own endpoints and is not part of it. */
export function buildProfilePatch(
  form: ProfileForm,
  changedKeys: readonly ProfileFormKey[]
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    full_name: form.full_name,
    first_name: nullable(form.first_name),
    last_name: nullable(form.last_name),
    display_name: nullable(form.display_name),
    gender: nullable(form.gender),
    title_before: nullable(form.title_before),
    title_after: nullable(form.title_after),
    birthday: nullable(form.birthday),
    bio: nullable(form.bio),
    language: form.language,
    timezone: form.timezone,
    secondary_languages: form.secondary_languages,
    base_communication_tone: nullable(form.base_communication_tone),
    default_signature_template: nullable(form.default_signature_template),
    paragraph_spacing: form.paragraph_spacing,
    global_ai_autonomy_preference: nullable(form.global_ai_autonomy_preference),
    personal_risk_tolerance: nullable(form.personal_risk_tolerance),
    core_competencies: form.core_competencies,
    personal_values: form.personal_values,
    key_achievements: nullable(form.key_achievements),
    personal_mission_statement: nullable(form.personal_mission_statement),
    long_term_vision: nullable(form.long_term_vision),
    public_bio_short: nullable(form.public_bio_short),
    public_bio_long: nullable(form.public_bio_long),
    personal_website: nullable(form.personal_website),
    linkedin_profile_url: nullable(form.linkedin_profile_url),
    public_speaking_media_presence: form.public_speaking_media_presence,
    other_personal_links: form.other_links
      .map((link) => link.url.trim())
      .filter((url) => url.length > 0),
  }
  // A form default or an untouched empty control must never overwrite stored profile data.
  const changedColumns = new Set<string>(
    changedKeys.map(key => key === 'other_links' ? 'other_personal_links' : key)
  )
  return Object.fromEntries(Object.entries(fields).filter(([key]) => changedColumns.has(key)))
}

/**
 * Body for `updatePreferencesWithCanonicalAppearance`. Only the `profile` namespace of the bag is
 * sent: the endpoint replaces the whole bag, and that helper owns the read-modify-write that keeps
 * every other namespace (appearance, calendar, locale, ...) at its confirmed value.
 * `profileBag` is the namespace as last read from the server, so keys this page does not edit
 * survive.
 */
export function buildPreferencesPatch(
  form: ProfileForm,
  profileBag: Record<string, unknown>,
  changedKeys?: readonly ProfileFormKey[]
): Record<string, unknown> {
  const writesWorkingHours =
    changedKeys === undefined ||
    changedKeys.some(
      (key) => key === 'working_days' || key === 'working_from' || key === 'working_to'
    )
  return {
    auto_archive_completed_tasks: form.auto_archive_completed_tasks,
    show_weekends: form.show_weekends,
    week_start_day: form.week_start_day,
    task_reminder_hours: Math.min(168, Math.max(0, Math.round(form.task_reminder_hours))),
    additional_preferences: {
      profile: {
        ...profileBag,
        ...(form.holidays === null ? {} : { holidays: form.holidays }),
        other_links: form.other_links,
        education_entries: form.education_entries,
        other_sources: form.other_sources,
        max_ai_financial_approval_limit: form.max_ai_financial_approval_limit,
        max_ai_financial_approval_currency: form.max_ai_financial_approval_currency,
        // Only an actual working-hours edit replaces that namespace. An unrelated save must
        // preserve its absence too: absence means default workdays, while [] means no workdays.
        ...(writesWorkingHours
          ? {
              working_hours: {
                days: form.working_days,
                from: form.working_from,
                to: form.working_to,
              },
              default_working_hours: '',
            }
          : {}),
      },
    },
  }
}
