/**
 * A Board's property display choice lives in the authenticated user's existing
 * `user_preferences.additional_preferences` document. One top-level key per Board lets the
 * canonical preferences writer merge independent Board changes without replacing another Board's
 * choice. Field ids, rather than names or positions, survive schema renames and reordering.
 */

const PREFERENCE_PREFIX = 'boards.property_visibility.'
const MAX_PROPERTY_FIELDS = 500

type BoardPropertyPreference = Record<string, unknown>

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function boardPropertyVisibilityKey(boardId: string): string {
  return `${PREFERENCE_PREFIX}${boardId}`
}

function boardPropertyPreference(preferences: unknown, boardId: string): BoardPropertyPreference {
  const additional = record(record(preferences)?.additional_preferences)
  return record(additional?.[boardPropertyVisibilityKey(boardId)]) ?? {}
}

function validFieldIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const id of value) {
    if (typeof id !== 'string' || id.trim().length === 0 || id.length > 200 || seen.has(id))
      continue
    seen.add(id)
    ids.push(id)
    if (ids.length >= MAX_PROPERTY_FIELDS) break
  }
  return ids
}

export function hiddenBoardPropertyIds(preferences: unknown, boardId: string): ReadonlySet<string> {
  return new Set(validFieldIds(boardPropertyPreference(preferences, boardId).hidden_field_ids))
}

/** Saved ids are additive to the visibility choice in the same user/Board preference record. */
export function boardPropertyOrderIds(preferences: unknown, boardId: string): readonly string[] {
  return validFieldIds(boardPropertyPreference(preferences, boardId).ordered_field_ids)
}

/** Keep newly added fields in schema order after known saved ids, and ignore stale ids. */
export function orderedBoardPropertyIds(
  fieldIds: readonly string[],
  savedOrder: readonly string[]
): string[] {
  const present = new Set(fieldIds)
  const seen = new Set<string>()
  const ordered = savedOrder.filter((id) => {
    if (!present.has(id) || seen.has(id)) return false
    seen.add(id)
    return true
  })
  for (const id of fieldIds) {
    if (!seen.has(id)) {
      seen.add(id)
      ordered.push(id)
    }
  }
  return ordered
}

/** The fragment accepted by the existing authenticated preferences PATCH. */
export function boardPropertyVisibilityPatch(
  preferences: unknown,
  boardId: string,
  fieldId: string,
  visible: boolean
): { additional_preferences: Record<string, BoardPropertyPreference> } {
  const hidden = new Set(hiddenBoardPropertyIds(preferences, boardId))
  if (visible) hidden.delete(fieldId)
  else hidden.add(fieldId)
  return {
    additional_preferences: {
      [boardPropertyVisibilityKey(boardId)]: {
        ...boardPropertyPreference(preferences, boardId),
        hidden_field_ids: [...hidden].sort().slice(0, MAX_PROPERTY_FIELDS),
      },
    },
  }
}

/** The fragment accepted by the same authenticated preferences PATCH as visibility changes. */
export function boardPropertyOrderPatch(
  preferences: unknown,
  boardId: string,
  fieldIds: readonly string[]
): { additional_preferences: Record<string, BoardPropertyPreference> } {
  const ordered = validFieldIds(fieldIds)
  const included = new Set(ordered)
  const unobserved = boardPropertyOrderIds(preferences, boardId).filter((id) => !included.has(id))
  return {
    additional_preferences: {
      [boardPropertyVisibilityKey(boardId)]: {
        ...boardPropertyPreference(preferences, boardId),
        hidden_field_ids: [...hiddenBoardPropertyIds(preferences, boardId)]
          .sort()
          .slice(0, MAX_PROPERTY_FIELDS),
        ordered_field_ids: [...ordered, ...unobserved].slice(0, MAX_PROPERTY_FIELDS),
      },
    },
  }
}
