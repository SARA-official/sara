import { describe, expect, it } from 'vitest'

import type { ComposerFooterNotice } from '../contract'
import {
  COMPOSER_NOTICE_DECAY_FALLBACK_MS,
  COMPOSER_OFFLINE_KEYS,
  holdsNotice,
  noticeIdentity,
  parseCssDurationMs,
  resolveFooterSlots,
  resolveNoticeDecayMs,
  type ComposerFooterInput,
} from '../footer-slots'

const EVENT_NOTICE: ComposerFooterNotice = {
  kind: 'event',
  iconName: 'status.success',
  messageKey: 'chat.runtime.capabilityHandoff',
}

const STATUS_NOTICE: ComposerFooterNotice = {
  kind: 'agentStatus',
  statusTranslationKey: 'status.running',
  tone: 'progress',
}

function input(overrides: Partial<ComposerFooterInput> = {}): ComposerFooterInput {
  return {
    stage: 'working',
    isFocused: false,
    hasDraft: false,
    notice: { kind: 'empty' },
    noticeDecayed: false,
    isOffline: false,
    offlineReport: null,
    offlineReportDecayed: false,
    vocabularyAllowed: true,
    ...overrides,
  }
}

describe('footer left slot priority', () => {
  it('gives the slot to the typing hint while there is a draft, over an event and a status', () => {
    const slots = resolveFooterSlots(
      input({ hasDraft: true, notice: EVENT_NOTICE, isFocused: true })
    )

    expect(slots.left).toEqual({ kind: 'typingHint' })
  })

  it('gives the slot to a real event once the draft is gone', () => {
    const slots = resolveFooterSlots(input({ notice: EVENT_NOTICE }))

    expect(slots.left).toMatchObject({
      kind: 'event',
      iconName: 'status.success',
      messageKey: 'chat.runtime.capabilityHandoff',
      catalogue: 'root',
    })
  })

  it('gives the slot to the agent status only when no event holds it', () => {
    expect(resolveFooterSlots(input({ notice: STATUS_NOTICE })).left).toEqual({
      kind: 'agentStatus',
      statusTranslationKey: 'status.running',
      tone: 'progress',
    })
  })

  it('falls to empty when nothing claims the slot', () => {
    expect(resolveFooterSlots(input()).left).toEqual({ kind: 'empty' })
  })

  it('releases the slot once the event notice has decayed', () => {
    const slots = resolveFooterSlots(input({ notice: EVENT_NOTICE, noticeDecayed: true }))

    expect(slots.left).toEqual({ kind: 'empty' })
  })

  it('keeps a decayed event from outranking a standing agent status', () => {
    const slots = resolveFooterSlots(input({ notice: STATUS_NOTICE, noticeDecayed: true }))

    expect(slots.left.kind).toBe('agentStatus')
  })

  it('treats a typing hint sent by the screen as no claim of its own', () => {
    const slots = resolveFooterSlots(input({ notice: { kind: 'typingHint' }, hasDraft: false }))

    expect(slots.left).toEqual({ kind: 'empty' })
  })
})

describe('footer left slot, offline', () => {
  it('puts the standing offline line in the event slot', () => {
    const slots = resolveFooterSlots(input({ isOffline: true }))

    expect(slots.left).toMatchObject({
      kind: 'event',
      messageKey: COMPOSER_OFFLINE_KEYS.line,
      catalogue: 'chat',
    })
  })

  it('answers a refused send even though the refusal keeps the draft in the field', () => {
    const slots = resolveFooterSlots(
      input({ isOffline: true, hasDraft: true, offlineReport: 'refused' })
    )

    expect(slots.left).toMatchObject({ messageKey: COMPOSER_OFFLINE_KEYS.refused })
  })

  it('reports a queued send and then returns the slot after the report decays', () => {
    expect(
      resolveFooterSlots(input({ isOffline: true, offlineReport: 'queued' })).left
    ).toMatchObject({ messageKey: COMPOSER_OFFLINE_KEYS.queued })

    expect(
      resolveFooterSlots(
        input({ isOffline: true, offlineReport: 'queued', offlineReportDecayed: true })
      ).left
    ).toMatchObject({ messageKey: COMPOSER_OFFLINE_KEYS.line })
  })
})

describe('footer right slot', () => {
  it('shows the vocabulary only while the cursor is in the field', () => {
    expect(resolveFooterSlots(input({ isFocused: true })).vocabulary).toBe(true)
    expect(resolveFooterSlots(input({ isFocused: false })).vocabulary).toBe(false)
  })

  it('keeps the vocabulary beside the typing hint, which is not a notice', () => {
    expect(resolveFooterSlots(input({ isFocused: true, hasDraft: true })).vocabulary).toBe(true)
  })

  it('yields the vocabulary whenever a notice holds the left slot', () => {
    expect(resolveFooterSlots(input({ isFocused: true, notice: EVENT_NOTICE })).vocabulary).toBe(
      false
    )
    expect(resolveFooterSlots(input({ isFocused: true, notice: STATUS_NOTICE })).vocabulary).toBe(
      false
    )
    expect(resolveFooterSlots(input({ isFocused: true, isOffline: true })).vocabulary).toBe(false)
  })

  it('suppresses the vocabulary entirely at the done stage', () => {
    expect(resolveFooterSlots(input({ isFocused: true, stage: 'done' })).vocabulary).toBe(false)
  })

  it('lets the screen suppress the vocabulary but never force it on', () => {
    expect(
      resolveFooterSlots(input({ isFocused: true, vocabularyAllowed: false })).vocabulary
    ).toBe(false)
    expect(
      resolveFooterSlots(input({ isFocused: false, vocabularyAllowed: true })).vocabulary
    ).toBe(false)
  })

  it('is silent in both slots when the field is blurred and empty', () => {
    const slots = resolveFooterSlots(input({ isFocused: false, hasDraft: false }))

    expect(slots.left).toEqual({ kind: 'empty' })
    expect(slots.vocabulary).toBe(false)
  })
})

describe('notice decay window', () => {
  it('reads the token and falls back to nine seconds where it does not resolve', () => {
    expect(resolveNoticeDecayMs('9s')).toBe(9_000)
    expect(resolveNoticeDecayMs(' 400ms ')).toBe(400)
    expect(resolveNoticeDecayMs('')).toBe(COMPOSER_NOTICE_DECAY_FALLBACK_MS)
    expect(resolveNoticeDecayMs(null)).toBe(COMPOSER_NOTICE_DECAY_FALLBACK_MS)
    expect(resolveNoticeDecayMs('0s')).toBe(COMPOSER_NOTICE_DECAY_FALLBACK_MS)
  })

  it('rejects durations that are not a positive s or ms value', () => {
    expect(parseCssDurationMs('9')).toBeNull()
    expect(parseCssDurationMs('fast')).toBeNull()
  })

  it('restarts the window only when the notice itself changes', () => {
    expect(noticeIdentity(EVENT_NOTICE)).toBe(noticeIdentity({ ...EVENT_NOTICE }))
    expect(noticeIdentity(EVENT_NOTICE)).not.toBe(
      noticeIdentity({ ...EVENT_NOTICE, messageKey: 'chat.states.stalled' })
    )
    expect(noticeIdentity(STATUS_NOTICE)).not.toBe(noticeIdentity({ kind: 'empty' }))
  })
})

describe('holdsNotice', () => {
  it('counts events and agent statuses, never the typing hint or silence', () => {
    expect(
      holdsNotice({ kind: 'event', iconName: 'status.info', messageKey: 'x', catalogue: 'root' })
    ).toBe(true)
    expect(
      holdsNotice({ kind: 'agentStatus', statusTranslationKey: 'status.done', tone: 'success' })
    ).toBe(true)
    expect(holdsNotice({ kind: 'typingHint' })).toBe(false)
    expect(holdsNotice({ kind: 'empty' })).toBe(false)
  })
})
