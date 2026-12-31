import { readFile } from 'node:fs/promises'
import { describe, it, expect } from 'vitest'
import { repositoryPath } from '../repositoryPath'

describe('Chat prepared-data consumption', () => {
  it('CoreEngine brief executor prefers prepared workspace service', async () => {
    const source = await readFile(
      repositoryPath('apps/core/src/coreengine/executor/executePlan.ts'),
      'utf8'
    )

    expect(source).toContain('import { preparedWorkspaceService }')
    expect(source).toContain('preparedWorkspaceService.getLatestPreparedBrief')
    expect(source).toContain('HEARTBEAT_CHAT_PREPARED_READS_ENABLED')
    expect(source).toContain('isTenantAllowedByCanary')
    expect(source).toContain('mailThreads.length === 0')
    expect(source).toContain('calendarEntries.length === 0')
    expect(source).toContain('prepared_fallback_reason')
    expect(source).toContain("preparedFallbackReason = 'prepared_empty'")
  })

  /**
   * RETIRED 2026-08-17 (TD-048): 'chat stream preserves deterministic-first with optional
   * grounded synthesis block'.
   *
   * What the rule WAS: the grounded-insight block is string-appended to `responseContent`,
   * asserted as the literal source text
   * `responseContent}${formatGroundedInsightBlock(groundedSynthesis)}`.
   *
   * What the product does NOW: `formatGroundedInsightBlock` still exists
   * (`routes/chat/stream.ts:1047`) and is still called (`:4021`, `:4081`), but the block is
   * emitted as its own SSE `content` event — `sendSSEEvent(reply, 'content', { content:
   * synthesisText })` — rather than concatenated into `responseContent`.
   *
   * So the CAPABILITY survives: a grounded synthesis still reaches the client. Only the
   * delivery mechanism changed. The rule this test pinned no longer exists.
   *
   * Why retired rather than re-pointed at the new source string: it asserted SOURCE TEXT, which
   * is precisely why it could not distinguish a refactor from a deletion — it failed here for a
   * change that broke nothing. Re-aiming the literal at each refactor preserves that property
   * and manufactures the appearance of coverage without the substance. It was also never
   * selected by affected-scoped validation from `dev`, so it had gone unobserved rather than
   * detected-and-tolerated (TD-047).
   *
   * WHAT IS NOW UNGUARDED, stated plainly: nothing asserts that a grounded synthesis reaches
   * the client at all.
   *
   * Replacement is triggered, not dated: when WS5's P25 touches `routes/chat/stream.ts`, write
   * a behavioural test that observes the SSE `content` event. That puts the coverage in the
   * hands of someone already inside the file, instead of bolting an SSE harness onto an
   * unrelated unit. See TD-048.
   */
})
