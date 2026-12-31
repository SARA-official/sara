import { isStatusKey, STATUS_TRANSLATION_KEY } from '@sara/contracts'
import { isTaskPriorityKey, taskPriorityTranslationKey } from '@/features/tasks/model/priority'

import type { KanbanGroupFieldCandidate } from './boardKanbanModel'
import { isBoardProjectedOptionFieldType } from './boardQueryProjectionAdapter'

/** The one displayed name for a lane, including its saved-view Show-again action. */
export function boardKanbanLaneLabel(
  field: KanbanGroupFieldCandidate,
  key: string,
  translate: (key: string) => string
): string {
  if (field.isNative && field.nativeColumn === 'status' && isStatusKey(key)) {
    return translate(STATUS_TRANSLATION_KEY[key])
  }
  if (field.isNative && field.nativeColumn === 'priority' && isTaskPriorityKey(key)) {
    return translate(taskPriorityTranslationKey(key))
  }
  const label = field.optionLabels[key]
  if (label === undefined) {
    return isBoardProjectedOptionFieldType(field.fieldType)
      ? `${key} ${translate('boards.options.marker.unknown')}`
      : key
  }
  return field.archivedOptionKeys.includes(key)
    ? `${label} ${translate('boards.options.marker.archived')}`
    : label
}
