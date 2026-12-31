/**
 * Placeholder catalogue. decided 2026-08-14: the placeholder is one generic line, identical
 * in every stage and both locales — the stage-specific variants wrapped past the one-line door on
 * a phone and were retired. There is no hardcoded placeholder text in this pane; the single key
 * below is the only placeholder the composer can ever show.
 */

import type { ComposerStage } from './contract'

/** Key is relative to the `chat` namespace. */
export const COMPOSER_PLACEHOLDER_KEY = 'composer.placeholder.entry'

export function placeholderKeyForStage(_stage: ComposerStage): string {
  return COMPOSER_PLACEHOLDER_KEY
}
