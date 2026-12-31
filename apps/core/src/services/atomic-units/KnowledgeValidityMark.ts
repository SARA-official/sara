import { DEFAULT_TIME_ZONE } from '@sara/contracts'
import { formatLocalTimeLabel } from '../../ai-employees/canonical/tools/executor/localTimeFields'

/** An active statement and the older statement of the same label and subject that it superseded. */
export type ValidityPair = { label: string; newAt: string; newText: string; oldAt: string; oldText: string }

const localTime = (instant: string) => formatLocalTimeLabel(instant, DEFAULT_TIME_ZONE, false) ?? 'unknown'

/** Exactly two lines: which version holds and which one it replaced, both with their own instant. */
export function renderValidityPair(pair: ValidityPair): [string, string] {
  const newAt = localTime(pair.newAt)
  const oldAt = localTime(pair.oldAt)
  return [
    `gilt (Stand ${newAt}): ${pair.newText}`,
    `  überholt (Stand ${oldAt}): ${pair.oldText}. Ersetzt durch den Stand ${newAt}.`,
  ]
}
