/**
 * "How many units moved since this page was written?", answered without reading a unit.
 *
 * The read path used to answer it by assembling the whole wiki input and comparing fingerprints.
 * Measured on dev 2026-09-05, that is 2.4 s to resolve participating threads plus 57.7 s to read
 * their context at 106 threads -- per page view, on a page that had not changed. The owner ruling
 * is that a stored page is served instantly, so the read may not do that work at all.
 *
 * What replaces it is one indexed count over `atomic_unit_head`, across the object_refs the stored
 * page recorded as its own (`included_object_refs`: the subject plus its participating threads).
 * `updated_at` moves on every head write, so this sees strictly MORE than the projection lifecycle
 * trigger does: that trigger is AFTER UPDATE only (so a brand-new head fires nothing) and its WHEN
 * clause watches `current_unit_id`, `contradiction_group_id` and `exposure_state` only (so a
 * Confirm, which bumps `current_assessment_id`/`head_version`/`updated_at`, fires nothing either).
 *
 * No new index. Re-measured on dev 2026-09-05 as `sara_app` with the real 107-ref set:
 * 0.026-0.19 ms while the page is fresh (`idx_atomic_unit_head_updated` takes the `updated_at`
 * range as an index bound and nothing survives it), degrading to 350-735 ms against a four-day-old
 * watermark -- same index, but ~330 rows now survive the bound and each one pays the RLS policy.
 * It is `idx_atomic_unit_head_updated` in BOTH cases; the earlier claim that the planner flips to
 * `idx_atomic_unit_head_subject_scope_current` was wrong. Array width is irrelevant -- 107 refs
 * measured the same as 41.
 *
 * The number is also the disclosure: `regeneration.units_newer_than_page` on the page, and the
 * "N recorded units changed since then" sentence in the chat read. One query, both jobs.
 */
export interface ObjectWikiStalenessProbe {
  countUnitsNewerThan(input: {
    readonly tenantId: string
    /** The subject's object_ref plus every participating thread the stored page covered. */
    readonly objectRefIds: readonly string[]
    /** The stored page's `generated_at`. */
    readonly since: string
  }): Promise<number>
}

/** Never claim a page is behind because the probe is unavailable; a read must still answer. */
export const OBJECT_WIKI_STALENESS_UNKNOWN = -1
