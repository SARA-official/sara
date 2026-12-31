'use client'

/**
 * The reader's clock — one of them, for the whole screen.
 *
 * Three regions of Today are measured against "now": the day strip draws a now-line, a decision
 * card prints "in two days" instead of a date, and a workforce row prints how long ago a run last
 * reported. Wave 1 gave two of them their own clock and left the third reading `Date.now()` once at
 * mount, which is three answers to one question — and on a screen whose whole claim is that it
 * tells the truth about time, three answers that drift apart by a minute is one answer too many.
 *
 * So the clock is the screen's. `StartScreen` calls this once and hands the moment down; the panes
 * keep their nullable `nowIso` props, which is what lets each of them be rendered and tested on its
 * own without a timer, and their local fallbacks stay dormant whenever the composition supplies a
 * moment.
 *
 * **It returns null on the server and on the first client render.** That is not a degraded state:
 * the server has no reader's clock, a moment rendered there is stale before it arrives, and naming
 * one during render is a hydration mismatch. The moment is named in an effect, after mount, and
 * renamed every minute.
 *
 * A minute is the resolution these three readings have. On the 720px desk measure one minute of the
 * strip's eleven-hour window is roughly one pixel, so a finer tick would repaint for nothing; a
 * coarser one would visibly lag the line behind the hour it marks. The interval is not aligned to
 * the wall-clock minute — alignment would buy at most 59 seconds of accuracy, under one pixel, at
 * the cost of a second timer, and every mark it moves is a soft one.
 *
 * Reading the local clock is not formatting. Nothing here produces a displayed string, so the rule
 * that every displayed date, time and number goes through `@/i18n/formats` is untouched.
 */

import { useEffect, useState } from 'react'

/** How often the screen's moment is renamed. One minute; see the note above. */
export const START_CLOCK_INTERVAL_MS = 60_000

/**
 * ISO 8601 "now" once the client knows it, or null.
 *
 * @param enabled - False stops the clock entirely and pins the result at null. A pane sets this
 * from whether its caller already supplied a moment: when a `nowIso` prop is given it is the
 * authority, and a second timer running behind it would be a second answer to one question.
 */
export function useNowIso(enabled = true): string | null {
  const [nowIso, setNowIso] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) {
      setNowIso(null)
      return
    }

    setNowIso(new Date().toISOString())
    const timer = setInterval(() => setNowIso(new Date().toISOString()), START_CLOCK_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [enabled])

  return enabled ? nowIso : null
}
