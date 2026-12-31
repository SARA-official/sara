/**
 * RRULE Parser and Expander
 *
 * Parses RRULE strings (RFC 5545) and generates recurring event instances.
 *
 * Reference: https://datatracker.ietf.org/doc/html/rfc5545#section-3.3.10
 *
 * Created: 2026-02-11
 */

export interface RecurringEventInstance {
  id: string
  start_time: Date
  end_time: Date
  original_event_id: string
  recurrence_instance_id: string
}

export interface RRuleOptions {
  frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
  interval?: number
  until?: Date
  count?: number
  byDay?: number[] // 0=Sunday, 6=Saturday
  byMonthDay?: number
  byMonth?: number[]
  bySetPos?: number
}

export class RRuleExpander {
  /**
   * Parse RRULE string to options object
   */
  parseRRule(rrule: string): RRuleOptions {
    const options: RRuleOptions = {
      frequency: 'DAILY',
      interval: 1,
    }

    const parts = rrule.split(';')

    for (const part of parts) {
      const [key, value] = part.split('=')

      switch (key.toUpperCase()) {
        case 'FREQ':
          options.frequency = value as RRuleOptions['frequency']
          break

        case 'INTERVAL':
          options.interval = parseInt(value)
          break

        case 'UNTIL': {
          // Format: 19960401T150000Z or 19960401
          const untilStr = value.replace(/[-:]/g, '')
          if (untilStr.includes('T')) {
            options.until = new Date(
              untilStr.substring(0, 4) +
                '-' +
                untilStr.substring(4, 6) +
                '-' +
                untilStr.substring(6, 8) +
                'T' +
                untilStr.substring(9, 11) +
                ':' +
                untilStr.substring(11, 13) +
                ':' +
                untilStr.substring(13, 15) +
                'Z'
            )
          } else {
            options.until = new Date(
              untilStr.substring(0, 4) +
                '-' +
                untilStr.substring(4, 6) +
                '-' +
                untilStr.substring(6, 8)
            )
          }
          break
        }

        case 'COUNT':
          options.count = parseInt(value)
          break

        case 'BYDAY': {
          const dayMap: Record<string, number> = {
            SU: 0,
            MO: 1,
            TU: 2,
            WE: 3,
            TH: 4,
            FR: 5,
            SA: 6,
          }
          options.byDay = value.split(',').map((d) => dayMap[d])
          break
        }

        case 'BYMONTHDAY':
          options.byMonthDay = parseInt(value)
          break

        case 'BYMONTH':
          options.byMonth = value.split(',').map((m) => parseInt(m) - 1) // 0-indexed
          break

        case 'BYSETPOS':
          options.bySetPos = parseInt(value)
          break
      }
    }

    return options
  }

  /**
   * Generate recurring event instances
   */
  generateInstances(
    baseEvent: {
      id: string
      start_time: Date
      end_time: Date
      title: string
      description?: string
      all_day?: boolean
      location?: string
    },
    rrule: string,
    rangeStart: Date,
    rangeEnd: Date,
    exceptions?: Date[] // Specific dates to skip
  ): RecurringEventInstance[] {
    const options = this.parseRRule(rrule)
    const instances: RecurringEventInstance[] = []

    const duration = baseEvent.end_time.getTime() - baseEvent.start_time.getTime()
    let currentDate = new Date(baseEvent.start_time)

    // Safety limit to prevent infinite loops
    const maxInstances = options.count || 1000
    let count = 0

    while (count < maxInstances) {
      // Check count limit
      if (options.count && count >= options.count) {
        break
      }

      // Check until limit
      if (options.until && currentDate > options.until) {
        break
      }

      // Check range limit
      if (currentDate > rangeEnd) {
        break
      }

      // Apply filters based on RRULE options
      if (this.matchesFilters(currentDate, options)) {
        // Check if this instance is within range
        if (currentDate >= rangeStart && currentDate <= rangeEnd) {
          // Check exceptions
          const isException = exceptions?.some((exc) => {
            const excDate = new Date(exc)
            return excDate.toDateString() === currentDate.toDateString()
          })

          if (!isException) {
            instances.push({
              id: crypto.randomUUID(),
              start_time: new Date(currentDate),
              end_time: new Date(currentDate.getTime() + duration),
              original_event_id: baseEvent.id,
              recurrence_instance_id: `${baseEvent.id}-${currentDate.getTime()}`,
            })
          }
        }
      }

      // Advance to next occurrence
      currentDate = this.getNextOccurrence(currentDate, options)
      count++
    }

    return instances
  }

  /**
   * Check if date matches RRULE filters
   */
  private matchesFilters(date: Date, options: RRuleOptions): boolean {
    // Filter by month
    if (options.byMonth && !options.byMonth.includes(date.getMonth())) {
      return false
    }

    // Filter by day of week
    if (options.byDay && !options.byDay.includes(date.getDay())) {
      return false
    }

    // Filter by day of month
    if (options.byMonthDay && date.getDate() !== options.byMonthDay) {
      return false
    }

    return true
  }

  /**
   * Calculate next occurrence date based on frequency and interval
   */
  private getNextOccurrence(date: Date, options: RRuleOptions): Date {
    const next = new Date(date)
    const { frequency, interval = 1 } = options

    switch (frequency) {
      case 'DAILY':
        next.setDate(next.getDate() + interval)
        break

      case 'WEEKLY':
        next.setDate(next.getDate() + interval * 7)
        break

      case 'MONTHLY':
        next.setMonth(next.getMonth() + interval)
        break

      case 'YEARLY':
        next.setFullYear(next.getFullYear() + interval)
        break
    }

    return next
  }

  /**
   * Expand instances for multiple events
   */
  expandEvents(
    events: Array<{
      id: string
      start_time: Date
      end_time: Date
      title: string
      description?: string
      all_day?: boolean
      location?: string
      recurrence_rule?: string | null
      recurrence_exceptions?: Date[]
      [key: string]: any
    }>,
    rangeStart: Date,
    rangeEnd: Date
  ): Array<{ event: any; instance?: RecurringEventInstance }> {
    const results: Array<{ event: any; instance?: RecurringEventInstance }> = []

    for (const event of events) {
      if (event.recurrence_rule) {
        try {
          const instances = this.generateInstances(
            event,
            event.recurrence_rule,
            rangeStart,
            rangeEnd,
            event.recurrence_exceptions
          )

          for (const instance of instances) {
            results.push({
              event: { ...event, is_recurring_instance: true },
              instance,
            })
          }
        } catch (error) {
          console.error('[RRuleExpander] Error expanding event:', error)
          // Include original event if expansion fails
          results.push({ event })
        }
      } else {
        results.push({ event })
      }
    }

    // Sort by start time
    results.sort((a, b) => {
      const aTime = a.instance?.start_time || a.event.start_time
      const bTime = b.instance?.start_time || b.event.start_time
      return aTime.getTime() - bTime.getTime()
    })

    return results
  }
}

export const rruleExpander = new RRuleExpander()
