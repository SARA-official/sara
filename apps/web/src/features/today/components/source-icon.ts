import type { IconName } from '@/design-system'

import type { TodayBriefSourceKind } from '../contract/brief'

/** Maps the contract's source kinds onto semantic design-system icons. */
export const SOURCE_ICON: Record<TodayBriefSourceKind, IconName> = {
  email: 'entity.email',
  event: 'entity.event',
  task: 'entity.task',
  company: 'entity.company',
  file: 'entity.file',
  note: 'entity.note',
  web: 'navigation.external',
  chart: 'navigation.activity',
  board: 'entity.project',
  knowledge: 'navigation.knowledge',
  receipt: 'entity.file',
  person: 'entity.contact',
  initiative: 'entity.initiative',
}
