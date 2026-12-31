import type { ObjectWikiInput, ObjectWikiInputUnit } from './ObjectWikiProjectionContracts'

/** Admission groups equivalent assertions; each original unit remains independently fenced. */
export function objectWikiGroupIndex(input: Pick<ObjectWikiInput, 'units' | 'unit_groups'>) {
  const byId = new Map(input.units.map((unit) => [unit.unit_id, unit]))
  const index = new Map<string, readonly ObjectWikiInputUnit[]>()
  for (const ids of input.unit_groups ?? []) {
    const members = ids
      .map((id) => byId.get(id))
      .filter((unit): unit is ObjectWikiInputUnit => unit !== undefined)
    for (const member of members) index.set(member.unit_id, members)
  }
  for (const unit of input.units) if (!index.has(unit.unit_id)) index.set(unit.unit_id, [unit])
  return index
}

export function expandObjectWikiUnitIds(
  ids: readonly string[],
  groups: ReadonlyMap<string, readonly ObjectWikiInputUnit[]>
): string[] {
  return [...new Set(ids.flatMap((id) => groups.get(id)?.map((unit) => unit.unit_id) ?? [id]))]
}

export function objectWikiGroupRepresentatives(
  units: readonly ObjectWikiInputUnit[],
  unit_groups?: ObjectWikiInput['unit_groups']
): ObjectWikiInputUnit[] {
  const groups = objectWikiGroupIndex({ units, unit_groups })
  const seen = new Set<string>()
  return units.filter((unit) => {
    if (seen.has(unit.unit_id)) return false
    for (const member of groups.get(unit.unit_id) ?? [unit]) seen.add(member.unit_id)
    return true
  })
}
