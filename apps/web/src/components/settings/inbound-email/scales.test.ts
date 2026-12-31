import { describe, expect, it } from 'vitest'

import type { InboundEmailRuleGroups } from '@/lib/api/settings-inbound-email'

import {
  applyRelevanceSwitch,
  buildInboundEmailScales,
  cloneRuleGroups,
  CUSTOM_POSITION_ID,
  describeRelevanceSwitch,
  diffRuleGroups,
  EDITABLE_GROUP_IDS,
  GROUP_KEYS,
  isEmptyPatch,
  matchScalePosition,
  OUTER_TUPLES_STATUS,
  OUTER_TUPLES_WRITTEN_ON,
  patchedGroups,
  RELEVANCE_SWITCHES,
  relevanceMatchesPresets,
  SCALE_GROUP_IDS,
  SHIPPED_DEFAULTS,
  type ScaleGroupId,
} from './scales'

/**
 * The shipped defaults, restated as literals.
 *
 * This is deliberately a second copy: `SHIPPED_DEFAULTS` is what the UI believes the services
 * ship, and this block is what was measured on 2026-08-09 in `getDefaultSettings()` of
 * `EmailGateLaneAService` (blocking, importance, relevance), `EmailGateLaneBService` (routing) and
 * `EmailGateLaneDService` (autonomy, lean). A drift between them must be a test failure, because
 * the alternative is silently re-tuning the middle position for every user who never touched this
 * page.
 */
const MEASURED_SHIPPED_DEFAULTS: InboundEmailRuleGroups = {
  blocking: {
    trust_drop_threshold: 15,
    trust_quarantine_threshold: 30,
    rspamd_score_multiplier: 1,
    rspamd_soft_reject_penalty: 5,
    rspamd_add_header_penalty: 8,
    rspamd_reject_penalty: 20,
  },
  importance: {
    relevance_keep_high_threshold: 70,
    relevance_keep_normal_threshold: 35,
  },
  relevance: {
    reply_thread_relevance_bonus: 25,
    known_correspondent_trust_bonus: 12,
  },
  routing: {
    route_priority_threshold: 0.78,
    route_normal_threshold: 0.55,
    route_hold_threshold: 0.38,
  },
  autonomy: {
    ai_takeover_enabled: true,
    ai_takeover_min_confidence: 0.68,
  },
  lean: {
    lane_a_trust_weight: 0.12,
    lane_a_relevance_weight: 0.35,
    lane_b_semantic_weight: 0.43,
    relationship_weight: 0.25,
    sent_volume_weight: 0.08,
    thread_reciprocity_weight: 0.12,
  },
}

/** Which way each outer position is allowed to move each key, relative to the middle. */
const EXPECTED_DIRECTION: Record<
  ScaleGroupId,
  Record<string, Record<string, 'up' | 'down' | 'same'>>
> = {
  blocking: {
    relaxed: {
      trust_drop_threshold: 'down',
      trust_quarantine_threshold: 'down',
      rspamd_score_multiplier: 'down',
      rspamd_soft_reject_penalty: 'down',
      rspamd_add_header_penalty: 'down',
      rspamd_reject_penalty: 'down',
    },
    strict: {
      trust_drop_threshold: 'up',
      trust_quarantine_threshold: 'up',
      rspamd_score_multiplier: 'up',
      rspamd_soft_reject_penalty: 'up',
      rspamd_add_header_penalty: 'up',
      rspamd_reject_penalty: 'up',
    },
  },
  importance: {
    selective: {
      relevance_keep_high_threshold: 'up',
      relevance_keep_normal_threshold: 'up',
    },
    generous: {
      relevance_keep_high_threshold: 'down',
      relevance_keep_normal_threshold: 'down',
    },
  },
  routing: {
    cautious: {
      route_priority_threshold: 'up',
      route_normal_threshold: 'up',
      route_hold_threshold: 'up',
    },
    decisive: {
      route_priority_threshold: 'down',
      route_normal_threshold: 'down',
      route_hold_threshold: 'down',
    },
  },
  autonomy: {
    off: {
      ai_takeover_min_confidence: 'same',
    },
    veryConfident: {
      ai_takeover_min_confidence: 'up',
    },
    often: {
      ai_takeover_min_confidence: 'down',
    },
  },
  lean: {
    sender: {
      lane_a_trust_weight: 'up',
      relationship_weight: 'up',
      sent_volume_weight: 'up',
      thread_reciprocity_weight: 'up',
      lane_b_semantic_weight: 'down',
      lane_a_relevance_weight: 'down',
    },
    topic: {
      lane_a_trust_weight: 'down',
      relationship_weight: 'down',
      sent_volume_weight: 'down',
      thread_reciprocity_weight: 'down',
      lane_b_semantic_weight: 'up',
      lane_a_relevance_weight: 'up',
    },
  },
}

const scales = buildInboundEmailScales(SHIPPED_DEFAULTS)

describe('scales — shipped defaults', () => {
  it('matches the values measured in the services, group by group', () => {
    expect(SHIPPED_DEFAULTS).toEqual(MEASURED_SHIPPED_DEFAULTS)
  })

  it('puts exactly those defaults on the middle position of every scale', () => {
    expect(scales.blocking.positions.find((p) => p.id === 'balanced')?.values).toEqual({
      trust_drop_threshold: 15,
      trust_quarantine_threshold: 30,
      rspamd_score_multiplier: 1,
      rspamd_soft_reject_penalty: 5,
      rspamd_add_header_penalty: 8,
      rspamd_reject_penalty: 20,
    })
    expect(scales.importance.positions.find((p) => p.id === 'balanced')?.values).toEqual({
      relevance_keep_high_threshold: 70,
      relevance_keep_normal_threshold: 35,
    })
    expect(scales.routing.positions.find((p) => p.id === 'balanced')?.values).toEqual({
      route_priority_threshold: 0.78,
      route_normal_threshold: 0.55,
      route_hold_threshold: 0.38,
    })
    expect(scales.autonomy.positions.find((p) => p.id === 'confident')?.values).toEqual({
      ai_takeover_enabled: true,
      ai_takeover_min_confidence: 0.68,
    })
    expect(scales.lean.positions.find((p) => p.id === 'balanced')?.values).toEqual({
      lane_a_trust_weight: 0.12,
      lane_a_relevance_weight: 0.35,
      lane_b_semantic_weight: 0.43,
      relationship_weight: 0.25,
      sent_volume_weight: 0.08,
      thread_reciprocity_weight: 0.12,
    })
  })

  it('keeps the shipped relevance bonuses as the "on" value of each switch', () => {
    expect(SHIPPED_DEFAULTS.relevance).toEqual({
      reply_thread_relevance_bonus: 25,
      known_correspondent_trust_bonus: 12,
    })
  })

  it('takes the middle position from whatever defaults the API reported, not from a copy', () => {
    const drifted = cloneRuleGroups(SHIPPED_DEFAULTS)
    drifted.blocking.trust_drop_threshold = 19
    const rebuilt = buildInboundEmailScales(drifted)
    expect(
      rebuilt.blocking.positions.find((p) => p.id === 'balanced')?.values.trust_drop_threshold
    ).toBe(19)
  })

  it('declares the outer tuples provisional and dates them', () => {
    // Replace both when the §6.1 calibration described in scales.ts has actually been run.
    expect(OUTER_TUPLES_STATUS).toBe('provisional')
    expect(OUTER_TUPLES_WRITTEN_ON).toBe('2026-08-09')
  })
})

describe('scales — key ownership', () => {
  it('never lets a position write a key outside its own group', () => {
    for (const group of SCALE_GROUP_IDS) {
      const expectedKeys = [...GROUP_KEYS[group]].sort()
      for (const position of scales[group].positions) {
        expect(
          { group, position: position.id, keys: Object.keys(position.values).sort() },
          `${group}/${position.id} must write exactly its own group's keys`
        ).toEqual({ group, position: position.id, keys: expectedKeys })
      }
    }
  })

  it('gives every relevance key to exactly one switch and no switch a foreign key', () => {
    const owned = RELEVANCE_SWITCHES.flatMap((definition) => definition.keys as string[])
    expect([...owned].sort()).toEqual([...GROUP_KEYS.relevance].sort())
    expect(new Set(owned).size).toBe(owned.length)
  })

  it('moves every outer position only in the stated direction', () => {
    for (const group of SCALE_GROUP_IDS) {
      const middle = scales[group].positions.find(
        (position) => position.id === scales[group].defaultPositionId
      )
      expect(middle).toBeDefined()
      const middleValues = middle!.values as unknown as Record<string, number>

      for (const position of scales[group].positions) {
        if (position.id === scales[group].defaultPositionId) continue
        const expected = EXPECTED_DIRECTION[group][position.id]
        expect(expected, `${group}/${position.id} has no declared direction`).toBeDefined()
        const values = position.values as unknown as Record<string, number>
        for (const [key, direction] of Object.entries(expected)) {
          if (direction === 'up') {
            expect(values[key], `${group}/${position.id}.${key}`).toBeGreaterThan(middleValues[key])
          } else if (direction === 'down') {
            expect(values[key], `${group}/${position.id}.${key}`).toBeLessThan(middleValues[key])
          } else {
            expect(values[key], `${group}/${position.id}.${key}`).toBe(middleValues[key])
          }
        }
      }
    }
  })

  it('keeps the autonomy switch itself the only thing "off" changes', () => {
    const off = scales.autonomy.positions.find((position) => position.id === 'off')
    expect(off?.values.ai_takeover_enabled).toBe(false)
    expect(off?.values.ai_takeover_min_confidence).toBe(
      SHIPPED_DEFAULTS.autonomy.ai_takeover_min_confidence
    )
    for (const position of scales.autonomy.positions) {
      if (position.id === 'off') continue
      expect(position.values.ai_takeover_enabled).toBe(true)
    }
  })

  it('keeps every lean weight non-zero in both directions', () => {
    for (const position of scales.lean.positions) {
      for (const value of Object.values(position.values)) {
        expect(value).toBeGreaterThan(0)
      }
    }
  })
})

describe('scales — matching a stored configuration', () => {
  it('names the position a stored configuration sits on', () => {
    expect(matchScalePosition(scales.blocking, SHIPPED_DEFAULTS.blocking)).toBe('balanced')
    expect(matchScalePosition(scales.autonomy, SHIPPED_DEFAULTS.autonomy)).toBe('confident')
  })

  it('reports custom for values that match no position, and does not snap them', () => {
    const stored = {
      ...SHIPPED_DEFAULTS.blocking,
      // An operator-page value: close to balanced, equal to nothing.
      trust_drop_threshold: 17,
    }
    expect(matchScalePosition(scales.blocking, stored)).toBe(CUSTOM_POSITION_ID)
    // The input is returned to the caller untouched — matching never rewrites.
    expect(stored.trust_drop_threshold).toBe(17)
    expect(
      isEmptyPatch(
        diffRuleGroups(
          { ...SHIPPED_DEFAULTS, blocking: stored },
          { ...SHIPPED_DEFAULTS, blocking: stored }
        )
      )
    ).toBe(true)
  })

  it('never still reports the middle when a single key differs from it', () => {
    // Every key counts. A near-miss is a different configuration, and the user is told so —
    // either by another named position that happens to hold exactly those values, or by Custom.
    for (const group of SCALE_GROUP_IDS) {
      const middleId = scales[group].defaultPositionId
      const middle = scales[group].positions.find((position) => position.id === middleId)!
      for (const key of GROUP_KEYS[group]) {
        const values = { ...(middle.values as unknown as Record<string, unknown>) }
        values[key] = typeof values[key] === 'boolean' ? !values[key] : Number(values[key]) + 3
        expect(
          matchScalePosition(scales[group], values as never),
          `${group}.${key} still reports the middle position`
        ).not.toBe(middleId)
      }
    }
  })

  it('reports custom for a value that lands between two positions', () => {
    for (const group of SCALE_GROUP_IDS) {
      const middle = scales[group].positions.find(
        (position) => position.id === scales[group].defaultPositionId
      )!
      const values = { ...(middle.values as unknown as Record<string, unknown>) }
      for (const key of GROUP_KEYS[group]) {
        // An offset no tuple uses, applied to every numeric key at once.
        if (typeof values[key] === 'number') values[key] = Number(values[key]) + 0.017
      }
      expect(matchScalePosition(scales[group], values as never), group).toBe(CUSTOM_POSITION_ID)
    }
  })
})

describe('scales — relevance switches', () => {
  const defaults = SHIPPED_DEFAULTS.relevance

  it('reads the shipped bonus as on and zero as off', () => {
    const replyThread = RELEVANCE_SWITCHES.find((s) => s.id === 'replyThread')!
    expect(describeRelevanceSwitch(replyThread, defaults, defaults)).toEqual({
      enabled: true,
      matchesPreset: true,
      values: { reply_thread_relevance_bonus: 25 },
    })
    const off = applyRelevanceSwitch(replyThread, defaults, defaults, false)
    expect(describeRelevanceSwitch(replyThread, off, defaults)).toEqual({
      enabled: false,
      matchesPreset: true,
      values: { reply_thread_relevance_bonus: 0 },
    })
  })

  it('reports a value that is neither the bonus nor zero as not matching the preset', () => {
    const knownCorrespondent = RELEVANCE_SWITCHES.find((s) => s.id === 'knownCorrespondent')!
    const stored = { ...defaults, known_correspondent_trust_bonus: 7 }
    const state = describeRelevanceSwitch(knownCorrespondent, stored, defaults)
    expect(state.matchesPreset).toBe(false)
    expect(state.values).toEqual({ known_correspondent_trust_bonus: 7 })
    expect(relevanceMatchesPresets(stored, defaults)).toBe(false)
  })

  it('touches only its own keys when toggled', () => {
    const knownCorrespondent = RELEVANCE_SWITCHES.find((s) => s.id === 'knownCorrespondent')!
    const next = applyRelevanceSwitch(knownCorrespondent, defaults, defaults, false)
    expect(next.known_correspondent_trust_bonus).toBe(0)
    expect(next.reply_thread_relevance_bonus).toBe(defaults.reply_thread_relevance_bonus)
  })
})

describe('scales — diffing', () => {
  it('produces an empty patch when nothing changed', () => {
    const patch = diffRuleGroups(SHIPPED_DEFAULTS, cloneRuleGroups(SHIPPED_DEFAULTS))
    expect(patch).toEqual({})
    expect(isEmptyPatch(patch)).toBe(true)
    expect(patchedGroups(patch)).toEqual([])
  })

  it('carries only the keys of the group a position changed', () => {
    for (const group of SCALE_GROUP_IDS) {
      for (const position of scales[group].positions) {
        const draft = cloneRuleGroups(SHIPPED_DEFAULTS)
        ;(draft as unknown as Record<string, unknown>)[group] = { ...position.values }
        const patch = diffRuleGroups(SHIPPED_DEFAULTS, draft) as Record<
          string,
          Record<string, unknown>
        >
        const touched = Object.keys(patch)
        expect(touched.every((id) => id === group)).toBe(true)
        for (const key of Object.keys(patch[group] ?? {})) {
          expect(GROUP_KEYS[group]).toContain(key)
        }
      }
    }
  })

  it('never invents a group that is not editable through this surface', () => {
    const draft = cloneRuleGroups(SHIPPED_DEFAULTS)
    draft.importance.relevance_keep_high_threshold = 82
    draft.lean.lane_b_semantic_weight = 0.58
    const patch = diffRuleGroups(SHIPPED_DEFAULTS, draft)
    expect(patchedGroups(patch)).toEqual(['importance', 'lean'])
    for (const group of patchedGroups(patch)) {
      expect(EDITABLE_GROUP_IDS).toContain(group)
    }
  })
})
