import { readBoardEntitySchema } from '@/lib/api/board-entity-schema'
import { createBoardField } from '@/lib/api/board-fields'
import { createBoardView, setDefaultBoardView } from '@/lib/api/board-views'
import { configFromPreview } from './boardSavedViewAdapter'

/** Use the same board-local field and shared view contracts as the column editor. */
export async function createTemplateView(boardId: string, name: string, columns: string[]) {
  const schema = await readBoardEntitySchema(boardId)
  if (schema.read_state !== 'loaded') throw new Error('Board schema unavailable')
  const tasks = schema.data.entity_types.find((entry) => entry.entity_type.key === 'task')
  if (!tasks) throw new Error('Task type unavailable')
  const key = 'phase_' + boardId.replaceAll('-', '')
  const result = await createBoardField(boardId, {
    entity_type_id: tasks.entity_type.id,
    key,
    name,
    scope: 'board_membership',
    field_type: 'select',
    options: columns.map((label, index) => ({
      label,
      key: 'phase_' + index,
      sort_order: index,
      is_default: index === 0,
    })),
  })
  const field = result.fields.find((entry) => entry.key === key)
  if (!field) throw new Error('Board phase field unavailable')
  const fresh = await readBoardEntitySchema(boardId)
  if (fresh.read_state !== 'loaded') throw new Error('Board schema unavailable')
  const config = configFromPreview({
    boardId,
    schema: fresh.data,
    entityTypeKey: 'task',
    view: 'kanban',
    density: 'comfortable',
    fields: [],
    group: 'board_membership:' + field.id,
    kanban: { groupOrder: 'option', showEmptyGroups: true },
  })
  if (!config) throw new Error('Invalid template view')
  const saved = await createBoardView(boardId, 'shared', config)
  await setDefaultBoardView(boardId, saved.id)
}
