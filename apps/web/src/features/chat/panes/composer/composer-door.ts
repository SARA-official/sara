/**
 * Pure helpers for the door (decided 2026-12-09, M0-B1-E1-C2-R1-S2-K1-G1-J1-A1-V1-U1-F1-O0-Z1).
 *
 * Kept apart from the component so the model chip's short name, the slash list's filter and the
 * context line a turn carries can be read and reasoned about without a layout engine.
 */

import type { ComposerContextPick, ComposerContextType } from './contract'

/* ---------------------------------------------------------------------------------------------- */
/* C2: the model chip's short name                                                                 */
/* ---------------------------------------------------------------------------------------------- */

/* Shared with Core, which names the model of the chat menu the same way. */
export { shortModelLabel } from '@sara/contracts'

/* ---------------------------------------------------------------------------------------------- */
/* J1: the slash list                                                                               */
/* ---------------------------------------------------------------------------------------------- */

export type ComposerSlashCommandId = 'new' | 'skill' | 'file' | 'contact' | 'model' | 'task'

/** The list's order, the prototype's order. */
export const SLASH_COMMAND_ORDER: readonly ComposerSlashCommandId[] = [
  'new',
  'skill',
  'file',
  'contact',
  'model',
  'task',
]

/** The list is up while the draft starts with `/`. */
export function isSlashDraft(value: string): boolean {
  return value.startsWith('/')
}

/** The commands whose token starts with what is typed up to the first space. */
export function filterSlashCommands<T extends { token: string }>(commands: readonly T[], value: string): T[] {
  const typed = (value.split(/\s/)[0] ?? '').toLowerCase()
  return commands.filter((command) => command.token.toLowerCase().startsWith(typed))
}

/* ---------------------------------------------------------------------------------------------- */
/* K1: the context line a turn carries                                                              */
/* ---------------------------------------------------------------------------------------------- */

/**
 * The draft plus one readable trailing line naming the picked records, e.g.
 * "Kontext: Anna Berger (Kontakt), Hofer GmbH (Unternehmen)". No ids, no hashes: the line is part of
 * the message the reader sends and reads back. Without picks the draft is returned unchanged.
 */
export function composeTurnText(
  draft: string,
  picks: readonly ComposerContextPick[],
  formatItem: (pick: ComposerContextPick) => string,
  formatLine: (items: string) => string
): string {
  if (picks.length === 0) return draft
  const line = formatLine(picks.map(formatItem).join(', '))
  const body = draft.replace(/\s+$/, '')
  return body ? `${body}\n\n${line}` : line
}

/** The icon each record type carries in pills and rows. */
export const CONTEXT_TYPE_ICONS = {
  contact: 'entity.contact',
  company: 'entity.company',
  project: 'entity.project',
  initiative: 'entity.initiative',
  task: 'entity.task',
} as const satisfies Record<ComposerContextType, string>

/* ---------------------------------------------------------------------------------------------- */
/* V1: the box's stages                                                                             */
/* ---------------------------------------------------------------------------------------------- */

export const DOOR_STAGE_COUNT = 4

/**
 * Natural (compact), half, large (72 %) and full. Every stage is at least the compact height and at
 * most what is available above the box's bottom edge.
 */
export function doorStageHeights(compact: number, viewportHeight: number, available: number): number[] {
  const cap = Math.max(compact, available)
  return [
    compact,
    Math.min(cap, Math.max(compact, Math.round(viewportHeight * 0.5))),
    Math.min(cap, Math.max(compact, Math.round(viewportHeight * 0.72))),
    cap,
  ]
}
