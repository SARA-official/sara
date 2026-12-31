'use client'

import { useTranslations } from 'next-intl'
import { SortMenu, type IconName } from '@/design-system'
import type { ContactsListUrlState, ContactsSort } from '../model/url-state'

type Structure = 'favourites' | 'none' | 'activity_age'

const ORDER: ReadonlyArray<{
  sort: ContactsSort
  icon: IconName
  /** The word for the order that reads naturally for this key, and for its reverse. */
  natural: 'az' | 'newestFirst' | 'mostFirst'
  reversed: 'za' | 'oldestFirst' | 'leastFirst'
}> = [
  { sort: 'name', icon: 'entity.contact', natural: 'az', reversed: 'za' },
  { sort: 'last_name', icon: 'entity.contact', natural: 'az', reversed: 'za' },
  { sort: 'last_contact', icon: 'status.pending', natural: 'newestFirst', reversed: 'oldestFirst' },
  { sort: 'company', icon: 'entity.company', natural: 'az', reversed: 'za' },
  { sort: 'volume', icon: 'entity.email', natural: 'mostFirst', reversed: 'leastFirst' },
  // Not in the v4 mock-up; kept because the previous list offered it and Core serves it.
  { sort: 'updated', icon: 'navigation.history', natural: 'newestFirst', reversed: 'oldestFirst' },
]

const STRUCTURES: ReadonlyArray<{ key: Structure; icon: IconName }> = [
  { key: 'favourites', icon: 'action.structureGrouped' },
  { key: 'none', icon: 'action.structureFlat' },
  { key: 'activity_age', icon: 'status.pending' },
]

/**
 * The menu speaks in the reader's terms ("newest first") while the URL keeps Core's vocabulary.
 * "Newest first" is Core's `desc` for last contact and "most first" is `desc` for volume, so the
 * menu's first direction maps to the order that reads naturally for each key.
 */
export function naturalOrder(sort: ContactsSort): 'asc' | 'desc' {
  return sort === 'last_contact' || sort === 'volume' || sort === 'updated' ? 'desc' : 'asc'
}

/** The structure the list actually shows: letter sections only exist for the name sorts. */
export function currentStructure(state: ContactsListUrlState): Structure {
  if (state.group === 'none' || state.group === 'activity_age') return state.group
  return state.sort === 'name' || state.sort === 'last_name' ? 'favourites' : 'none'
}

interface Props {
  state: ContactsListUrlState
  onChange: (patch: Pick<ContactsListUrlState, 'sort' | 'order' | 'group'>) => void
}

export function ContactsSortMenu({ state, onChange }: Props) {
  const t = useTranslations('crm.contactsV2.index')
  const tc = useTranslations('crm.contactsV2')
  const structure = currentStructure(state)
  const chosen = ORDER.find((option) => option.sort === state.sort)
  const flipped = state.order === naturalOrder(state.sort) ? chosen?.reversed : chosen?.natural
  const label =
    state.sort === 'name' || state.sort === 'last_name'
      ? t(`direction.${state.order === 'asc' ? 'az' : 'za'}`)
      : t(`sortShort.${state.sort}`)

  return (
    <SortMenu
      foldLabel
      label={label}
      title={t('sortTitle')}
      triggerTitle={t('sortTitle')}
      flipTitle={flipped ? t('flipTo', { direction: t(`direction.${flipped}`) }) : undefined}
      closeLabel={tc('close')}
      sortLabel={t('orderBy')}
      value={state.sort}
      direction={state.order}
      options={ORDER.map((option) => {
        const naturalDirection = naturalOrder(option.sort)
        return {
          value: option.sort,
          label: t(`sort.${option.sort}`),
          icon: option.icon,
          naturalDirection,
          directionLabels: {
            asc: t(`direction.${naturalDirection === 'asc' ? option.natural : option.reversed}`),
            desc: t(`direction.${naturalDirection === 'desc' ? option.natural : option.reversed}`),
          },
        }
      })}
      onSortChange={(value, order) => {
        const sort = value as ContactsSort
        onChange({
          sort,
          order,
          // Letter sections only mean something for the two name sorts.
          group:
            sort === state.sort || sort === 'name' || sort === 'last_name'
              ? state.group
              : structure === 'activity_age'
                ? 'activity_age'
                : 'none',
        })
      }}
      sections={[
        {
          id: 'structure',
          label: t('structure'),
          value: structure,
          options: STRUCTURES.map((option) => ({
            value: option.key,
            label: t(`structures.${option.key}`),
            icon: option.icon,
          })),
          onValueChange: (value) =>
            onChange(
              value === 'favourites'
                ? {
                    sort: state.sort === 'last_name' ? 'last_name' : 'name',
                    order:
                      state.sort === 'name' || state.sort === 'last_name' ? state.order : 'asc',
                    group: null,
                  }
                : { sort: state.sort, order: state.order, group: value as Exclude<Structure, 'favourites'> }
            ),
        },
      ]}
    />
  )
}
