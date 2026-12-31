/**
 * The footer slot machine.
 *
 * The footer is a fixed 16px band with two slots and no other behaviour. This module decides which
 * claimant holds the left slot and whether the right slot may speak. It is pure so the grammar can
 * be proven without a DOM: the component only renders what this returns.
 *
 * Left slot, in the canon's priority order:
 *
 *   0. an offline answer to the user's own Send (queued, or refused with the draft kept); then
 *      the composer's own answer to a dictation the browser refused (decided 2026-12-09)
 *   1. the typing hint, while there is a draft
 *   2. a real event with a 12px glyph — the standing offline line, then the screen's event notice
 *   3. an agent status
 *   4. empty
 *
 * Rung 0 sits above the typing hint deliberately. A refusal keeps the draft, so a refusal ranked
 * below the typing hint would be invisible exactly when it matters, and "never silently dropped"
 * outranks "typing hint first". Everything below rung 0 follows the canon order verbatim.
 *
 * Right slot: the vocabulary, only while the cursor is in the field, never while a notice (an event
 * or an agent status — not the typing hint) holds the left slot, and never at the done stage.
 * Blurred with an empty field, both slots are silent. That silence is the design: no standing
 * reassurance, no tip, no character count.
 */

import type { ApiErrorParam, StatusTone } from '@sara/contracts'

import type { IconName } from '@/design-system'

import type { ComposerFooterNotice, ComposerStage } from './contract'

/**
 * Which catalogue resolves a key. `root` keys are fully qualified and arrive from the screen
 * (`chat.*`, `status.*`, `errors.*`); `chat` keys are the composer's own, relative to the `chat`
 * namespace.
 */
export type ComposerCatalogue = 'root' | 'chat'

export type ComposerFooterLeftSlot =
  | { kind: 'typingHint' }
  | {
      kind: 'event'
      iconName: IconName
      messageKey: string
      params?: Record<string, ApiErrorParam>
      catalogue: ComposerCatalogue
    }
  | { kind: 'agentStatus'; statusTranslationKey: string; tone: StatusTone }
  | { kind: 'empty' }

/** What the composer itself reports after a Send attempt made while offline. */
export type ComposerOfflineReport = 'queued' | 'refused'

export interface ComposerFooterInput {
  stage: ComposerStage
  /** True while the cursor is in the field. */
  isFocused: boolean
  /** True while the field holds anything other than whitespace. */
  hasDraft: boolean
  /** The screen's claimant. `typingHint` from the screen is treated as "no claim". */
  notice: ComposerFooterNotice
  /** True once the screen's event notice has outlived its decay window. */
  noticeDecayed: boolean
  isOffline: boolean
  /** The composer's own answer to the last offline Send, or null. */
  offlineReport: ComposerOfflineReport | null
  /** True once the offline answer has outlived its decay window. */
  offlineReportDecayed: boolean
  /**
   * The composer's own event (a refused dictation), keyed in the `chat` catalogue. Ranked with the
   * offline answer: it answers something the reader just did, so the typing hint must not hide it.
   * Optional, so callers that never raise one keep compiling.
   */
  composerEvent?: { iconName: IconName; messageKey: string } | null
  /** True once the composer's own event has outlived its decay window. */
  composerEventDecayed?: boolean
  /** Screen-level permission for the right slot. It can only suppress. */
  vocabularyAllowed: boolean
}

export interface ComposerFooterSlots {
  left: ComposerFooterLeftSlot
  /** True when the right slot renders `/ snippets · @ context · ⌘J everything`. */
  vocabulary: boolean
}

/** Catalogue keys for the three offline lines, relative to the `chat` namespace. */
export const COMPOSER_OFFLINE_KEYS = {
  line: 'composer.offline.line',
  queued: 'composer.offline.queued',
  refused: 'composer.offline.refused',
} as const

/** Glyph for every offline line in the event slot. 12px, per the canon. */
export const COMPOSER_OFFLINE_ICON: IconName = 'status.blocked'

function offlineReportSlot(report: ComposerOfflineReport): ComposerFooterLeftSlot {
  return {
    kind: 'event',
    iconName: COMPOSER_OFFLINE_ICON,
    messageKey: report === 'queued' ? COMPOSER_OFFLINE_KEYS.queued : COMPOSER_OFFLINE_KEYS.refused,
    catalogue: 'chat',
  }
}

function resolveLeftSlot(input: ComposerFooterInput): ComposerFooterLeftSlot {
  if (input.offlineReport && !input.offlineReportDecayed) {
    return offlineReportSlot(input.offlineReport)
  }

  if (input.composerEvent && !input.composerEventDecayed) {
    return {
      kind: 'event',
      iconName: input.composerEvent.iconName,
      messageKey: input.composerEvent.messageKey,
      catalogue: 'chat',
    }
  }

  if (input.hasDraft) return { kind: 'typingHint' }

  if (input.isOffline) {
    return {
      kind: 'event',
      iconName: COMPOSER_OFFLINE_ICON,
      messageKey: COMPOSER_OFFLINE_KEYS.line,
      catalogue: 'chat',
    }
  }

  if (input.notice.kind === 'event' && !input.noticeDecayed) {
    return {
      kind: 'event',
      iconName: input.notice.iconName,
      messageKey: input.notice.messageKey,
      params: input.notice.params,
      catalogue: 'root',
    }
  }

  if (input.notice.kind === 'agentStatus') {
    return {
      kind: 'agentStatus',
      statusTranslationKey: input.notice.statusTranslationKey,
      tone: input.notice.tone,
    }
  }

  return { kind: 'empty' }
}

/** True when the left slot is held by a notice, which is what silences the vocabulary. */
export function holdsNotice(left: ComposerFooterLeftSlot): boolean {
  return left.kind === 'event' || left.kind === 'agentStatus'
}

export function resolveFooterSlots(input: ComposerFooterInput): ComposerFooterSlots {
  const left = resolveLeftSlot(input)
  const vocabulary =
    input.vocabularyAllowed && input.isFocused && input.stage !== 'done' && !holdsNotice(left)

  return { left, vocabulary }
}

/** The decay window's fallback, used until `--sara-motion-notice-decay` resolves. */
export const COMPOSER_NOTICE_DECAY_FALLBACK_MS = 9_000

/**
 * Parses a CSS duration into milliseconds. Returns null for anything that is not a positive `s` or
 * `ms` value, including the empty string a browserless environment hands back.
 */
export function parseCssDurationMs(value: string): number | null {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s)$/)
  if (!match) return null
  const amount = Number(match[1])
  if (!(amount > 0)) return null
  return match[2] === 's' ? amount * 1000 : amount
}

/**
 * The decay window is a dwell, not an animation, so `prefers-reduced-motion` does not shorten it.
 * That is what keeps a notice perceptible in both motion modes: it appears, it stays for the full
 * window, and then it leaves. Only the crossfade is motion, and only the crossfade is reduced.
 */
export function resolveNoticeDecayMs(cssValue: string | null | undefined): number {
  return (cssValue ? parseCssDurationMs(cssValue) : null) ?? COMPOSER_NOTICE_DECAY_FALLBACK_MS
}

/**
 * Identity of a notice, so the decay timer restarts when a genuinely new notice arrives and not on
 * every re-render.
 */
export function noticeIdentity(notice: ComposerFooterNotice): string {
  switch (notice.kind) {
    case 'event':
      return `event:${notice.messageKey}:${JSON.stringify(notice.params ?? {})}`
    case 'agentStatus':
      return `agentStatus:${notice.statusTranslationKey}`
    default:
      return notice.kind
  }
}
