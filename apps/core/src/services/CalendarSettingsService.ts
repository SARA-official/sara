import * as crypto from 'crypto'
import { getDatabase } from '../config/database'

export type CalendarDefaultView = 'month' | 'week' | 'day'
export type CalendarTimeFormat = 'auto' | '12h' | '24h'

export interface CalendarSettings {
  default_view: CalendarDefaultView
  week_start_day: number
  start_hour: number
  end_hour: number
  time_format: CalendarTimeFormat
  show_week_numbers: boolean
}

export type CalendarSettingsPatch = Partial<CalendarSettings>

const DEFAULT_CALENDAR_SETTINGS: CalendarSettings = {
  default_view: 'month',
  week_start_day: 1,
  start_hour: 8,
  end_hour: 24,
  time_format: 'auto',
  show_week_numbers: false,
}

function normalizeDefaultView(value: unknown): CalendarDefaultView {
  return value === 'week' || value === 'day' ? value : 'month'
}

function normalizeTimeFormat(value: unknown): CalendarTimeFormat {
  return value === '12h' || value === '24h' ? value : 'auto'
}

function normalizeInteger(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(max, Math.max(min, Math.round(numeric)))
}

interface CalendarSettingsRow {
  default_view?: unknown
  week_start_day?: unknown
  start_hour?: unknown
  end_hour?: unknown
  time_format?: unknown
  show_week_numbers?: unknown
}

function normalizeSettings(row: CalendarSettingsRow | null | undefined): CalendarSettings {
  const startHour = normalizeInteger(row?.start_hour, DEFAULT_CALENDAR_SETTINGS.start_hour, 0, 23)
  const endHour = normalizeInteger(row?.end_hour, DEFAULT_CALENDAR_SETTINGS.end_hour, 1, 24)

  return {
    default_view: normalizeDefaultView(row?.default_view),
    week_start_day: normalizeInteger(
      row?.week_start_day,
      DEFAULT_CALENDAR_SETTINGS.week_start_day,
      0,
      6
    ),
    start_hour: Math.min(startHour, endHour - 1),
    end_hour: Math.max(endHour, startHour + 1),
    time_format: normalizeTimeFormat(row?.time_format),
    show_week_numbers:
      typeof row?.show_week_numbers === 'boolean'
        ? row.show_week_numbers
        : DEFAULT_CALENDAR_SETTINGS.show_week_numbers,
  }
}

class CalendarSettingsService {
  private db = getDatabase()

  async getSettings(tenantId: string, userId: string): Promise<CalendarSettings> {
    const row = await this.db
      .selectFrom('calendar_settings')
      .select([
        'default_view',
        'week_start_day',
        'start_hour',
        'end_hour',
        'time_format',
        'show_week_numbers',
      ])
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .executeTakeFirst()

    return normalizeSettings(row)
  }

  async updateSettings(
    tenantId: string,
    userId: string,
    patch: CalendarSettingsPatch
  ): Promise<CalendarSettings> {
    const current = await this.getSettings(tenantId, userId)
    const next = normalizeSettings({
      ...current,
      ...patch,
    })

    const row = await this.db
      .insertInto('calendar_settings')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        user_id: userId,
        default_view: next.default_view,
        week_start_day: next.week_start_day,
        narrow_weekend: false,
        show_now_indicator: true,
        start_hour: next.start_hour,
        end_hour: next.end_hour,
        timezone: 'UTC',
        time_format: next.time_format,
        show_week_numbers: next.show_week_numbers,
        recurring_series_refresh_policy: 'monthly',
        model_backed_calendar_enrichment_enabled: false,
        calendar_enrichment_model: null,
        subscription_noise_shallow_enabled: true,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'user_id']).doUpdateSet({
          default_view: next.default_view,
          week_start_day: next.week_start_day,
          start_hour: next.start_hour,
          end_hour: next.end_hour,
          time_format: next.time_format,
          show_week_numbers: next.show_week_numbers,
          updated_at: new Date(),
        })
      )
      .returning([
        'default_view',
        'week_start_day',
        'start_hour',
        'end_hour',
        'time_format',
        'show_week_numbers',
      ])
      .executeTakeFirstOrThrow()

    return normalizeSettings(row)
  }
}

export const calendarSettingsService = new CalendarSettingsService()
