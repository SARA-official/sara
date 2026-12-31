import { sql, type RawBuilder } from 'kysely'

/**
 * Millisecond-exact keyset cursor for source discovery.
 *
 * A discovery cursor makes a round trip: Postgres computes it, the driver hands it over as a
 * JavaScript `Date`, and `AtomicUnitSourceDiscoveryService` persists that `Date` into
 * `semantic_source_admission_checkpoint.cursor_completed_at`. `Date` resolves to milliseconds, so a
 * `timestamptz` carrying microseconds is silently truncated on the way out and stored short.
 *
 * The next page is then read with the truncated value while the row is still compared at full
 * precision, so the row the previous page completed is selected again — `02:21:20.465792 >
 * 02:21:20.465000` holds in Postgres while both values are the same millisecond in JavaScript. The
 * adapter is right to reject that page: repeating the cursor position breaks the strict ordering
 * the repository owes it, and the checkpoint cannot advance past the row, so the family stops
 * discovering anything at all until someone clears the cursor by hand.
 *
 * Truncating the cursor here makes the value the repository filters on, orders by and returns the
 * same value the checkpoint is able to store. The keyset stays total: rows sharing a millisecond
 * are separated by the source id, which survives the round trip exactly.
 */
export function millisecondDiscoveryCursor(expression: RawBuilder<Date>): RawBuilder<Date> {
  return sql<Date>`date_trunc('milliseconds', ${expression})`
}
