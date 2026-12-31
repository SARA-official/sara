/**
 * Recurring Event Service
 *
 * Handles recurring calendar events using RRULE format (RFC 5545).
 * Expands recurring events into individual instances within a date range.
 *
 * Reference: https://datatracker.ietf.org/doc/html/rfc5545#section-3.3.10
 *
 * Created: 2026-02-10
 */

import { RRule, type Frequency, type Weekday } from 'rrule'

export interface RecurringEventInstance {
  id: string
  parent_event_id: string
  start_time: Date
  end_time: Date
  original_start: Date
}

export interface RecurringEventOptions {
  frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
  interval?: number
  count?: number
  until?: Date
  byDay?: string[] // MO, TU, WE, TH, FR, SA, SU
  byMonth?: number[] // 1-12
  byMonthDay?: number[] // 1-31
  bySetPos?: number[]
  wkst?: string // MO, TU, WE, TH, FR, SA, SU
}

export class RecurringEventService {
  /**
   * Parse RRULE string into RRule object
   */
  parseRRule(rrule: string, _startDate: Date): RRule {
    return RRule.fromString(rrule)
  }

  /**
   * Create RRULE string from options
   */
  createRRule(options: RecurringEventOptions, startDate: Date): string {
    const ruleOptions: any = {
      freq: this.mapFrequency(options.frequency),
      dtstart: startDate,
    }

    if (options.interval) ruleOptions.interval = options.interval
    if (options.count) ruleOptions.count = options.count
    if (options.until) ruleOptions.until = options.until
    if (options.byDay) ruleOptions.byweekday = options.byDay.map(this.mapDay)
    if (options.byMonth) ruleOptions.bymonth = options.byMonth
    if (options.byMonthDay) ruleOptions.bymonthday = options.byMonthDay
    if (options.bySetPos) ruleOptions.bysetpos = options.bySetPos
    if (options.wkst) ruleOptions.wkst = this.mapDay(options.wkst)

    const rule = new RRule(ruleOptions)
    return rule.toString()
  }

  /**
   * Expand recurring event into instances within a date range
   */
  expandRecurringEvent(
    eventId: string,
    startDate: Date,
    endDate: Date,
    duration: number, // in milliseconds
    rangeStart: Date,
    rangeEnd: Date
  ): RecurringEventInstance[] {
    const instances: RecurringEventInstance[] = []

    // Create RRule from start date
    const rule = new RRule({
      freq: RRule.DAILY,
      dtstart: startDate,
      count: 1, // Default to single instance if no recurrence
    })

    // Get all occurrences in range
    const occurrences = rule.between(rangeStart, rangeEnd, true)

    for (const occurrence of occurrences) {
      const instanceEnd = new Date(occurrence.getTime() + duration)

      instances.push({
        id: `${eventId}-${occurrence.getTime()}`,
        parent_event_id: eventId,
        start_time: occurrence,
        end_time: instanceEnd,
        original_start: occurrence,
      })
    }

    return instances
  }

  /**
   * Expand recurring event with RRULE
   */
  expandEventWithRRule(
    eventId: string,
    rrule: string,
    startDate: Date,
    duration: number,
    rangeStart: Date,
    rangeEnd: Date,
    exceptions?: Date[] // Dates to exclude
  ): RecurringEventInstance[] {
    const instances: RecurringEventInstance[] = []

    try {
      // Parse RRULE
      const rule = RRule.fromString(rrule)

      // Get all occurrences in range
      let occurrences = rule.between(rangeStart, rangeEnd, true)

      // Filter out exceptions
      if (exceptions && exceptions.length > 0) {
        const exceptionTimestamps = new Set(exceptions.map((d) => d.toISOString().split('T')[0]))
        occurrences = occurrences.filter(
          (occ) => !exceptionTimestamps.has(occ.toISOString().split('T')[0])
        )
      }

      // Create instances
      for (const occurrence of occurrences) {
        const instanceEnd = new Date(occurrence.getTime() + duration)

        instances.push({
          id: `${eventId}-${occurrence.getTime()}`,
          parent_event_id: eventId,
          start_time: occurrence,
          end_time: instanceEnd,
          original_start: occurrence,
        })
      }
    } catch (error) {
      console.error('[RecurringEventService] Failed to expand recurring event:', error)
    }

    return instances
  }

  /**
   * Get next occurrence of a recurring event
   */
  getNextOccurrence(rrule: string, afterDate: Date = new Date()): Date | null {
    try {
      const rule = RRule.fromString(rrule)
      const next = rule.after(afterDate, false)
      return next || null
    } catch (error) {
      console.error('[RecurringEventService] Failed to get next occurrence:', error)
      return null
    }
  }

  /**
   * Validate RRULE string
   */
  validateRRule(rrule: string): boolean {
    try {
      RRule.fromString(rrule)
      return true
    } catch {
      return false
    }
  }

  /**
   * Get human-readable description of RRULE
   */
  describeRRule(rrule: string): string {
    try {
      const rule = RRule.fromString(rrule)
      return rule.toText()
    } catch {
      return 'Invalid recurrence rule'
    }
  }

  /**
   * Map frequency string to RRule constant
   */
  private mapFrequency(frequency: string): Frequency {
    const map: Record<string, Frequency> = {
      DAILY: RRule.DAILY,
      WEEKLY: RRule.WEEKLY,
      MONTHLY: RRule.MONTHLY,
      YEARLY: RRule.YEARLY,
    }
    return map[frequency] || RRule.DAILY
  }

  /**
   * Map day string to RRule constant
   */
  private mapDay(day: string): Weekday {
    const map: Record<string, Weekday> = {
      MO: RRule.MO,
      TU: RRule.TU,
      WE: RRule.WE,
      TH: RRule.TH,
      FR: RRule.FR,
      SA: RRule.SA,
      SU: RRule.SU,
    }
    return map[day] || RRule.MO
  }
}

export const recurringEventService = new RecurringEventService()
