'use client'

import type { BoardEntityField, BoardEntityFieldType, BoardFieldValueInput } from '@sara/contracts'
import { useTranslations } from 'next-intl'
import type { CSSProperties } from 'react'
import { BoardFieldValueDisplay } from '@/lib/boards/BoardFieldValueDisplay'
import { Checkbox, SaraIcon } from '@/design-system'
import type { IconName } from '@/design-system'
import styles from './PropertyRow.module.css'

const fieldIcons = {
  text: 'field.text',
  rich_text: 'field.text',
  number: 'field.number',
  human_hours: 'field.number',
  checkbox: 'field.checkbox',
  date: 'field.date',
  datetime: 'field.date',
  date_range: 'field.date',
  select: 'field.select',
  status: 'field.select',
  multi_select: 'field.multiSelect',
  user: 'field.user',
  ai_employee: 'field.user',
  relation: 'field.relation',
  formula: 'field.computed',
  rollup: 'field.computed',
  url: 'field.url',
  email: 'field.email',
} as const satisfies Readonly<Record<BoardEntityFieldType, IconName>>

export const BOARD_OPTION_COLOR_CHOICES = [
  { id: 'default', value: null, className: styles.optionColorDefault },
  { id: 'grey', value: 'gray', className: styles.optionColorGrey },
  { id: 'brown', value: 'brown', className: styles.optionColorBrown },
  { id: 'orange', value: 'orange', className: styles.optionColorOrange },
  { id: 'yellow', value: 'yellow', className: styles.optionColorYellow },
  { id: 'green', value: 'green', className: styles.optionColorGreen },
  { id: 'blue', value: 'blue', className: styles.optionColorBlue },
  { id: 'purple', value: 'purple', className: styles.optionColorPurple },
  { id: 'pink', value: 'pink', className: styles.optionColorPink },
  { id: 'red', value: 'red', className: styles.optionColorRed },
] as const

export function getBoardOptionColorChoice(color: string | null | undefined) {
  return BOARD_OPTION_COLOR_CHOICES.find((choice) => choice.value === (color ?? null)) ?? null
}

export function BoardFieldPropertyIcon({
  fieldType,
  className,
}: {
  fieldType: BoardEntityFieldType
  className?: string
}) {
  return <SaraIcon className={className} decorative name={fieldIcons[fieldType]} size="xs" />
}

export type BoardFieldPropertyDefinition = Pick<BoardEntityField, 'field_type' | 'options'> & Partial<Pick<BoardEntityField, 'config_json'>>

export function BoardFieldPropertyValue({
  field,
  value,
  userLabel,
  unknownUserLabel,
}: {
  field: BoardFieldPropertyDefinition
  value: BoardFieldValueInput | null
  /** A roster-resolved label; User ids are never used as fallback display copy. */
  userLabel?: string | null
  /** Copy for a stored profile id missing from the currently readable roster. */
  unknownUserLabel?: string
}) {
  const valueT = useTranslations('boards.detail.value')
  const optionT = useTranslations('boards.options')
  const presentationOptions = field.options.map((option) => ({
    key: option.key,
    label: option.label,
    archived: option.archived_at !== null,
  }))


  if (field.field_type === 'user') {
    return value?.text ? (
      <span>{userLabel ?? unknownUserLabel ?? valueT('empty')}</span>
    ) : (
      <span data-property-empty>{valueT('empty')}</span>
    )
  }

  if (
    field.field_type === 'select' ||
    field.field_type === 'status' ||
    field.field_type === 'multi_select'
  ) {
    const keys =
      field.field_type === 'multi_select'
        ? (value?.option_keys ?? [])
        : value?.option_key
          ? [value.option_key]
          : []
    if (keys.length === 0) {
      return (
        <BoardFieldValueDisplay
          fieldType={field.field_type}
      config={field.config_json}
          value={value}
          options={presentationOptions}
        />
      )
    }
    return (
      <span className={styles.fieldOptions}>
        {keys.map((key) => {
          const option = field.options.find((entry) => entry.key === key)
          const state = !option ? 'unknown' : option.archived_at ? 'archived' : 'live'
          const colorChoice = getBoardOptionColorChoice(option?.color)
          return (
            <span
              key={key}
              className={`${styles.fieldOption} ${colorChoice?.className ?? ''}`}
              data-option-key={key}
              data-option-color={colorChoice?.id}
              data-option-state={state}
              style={
                option?.color && !colorChoice
                  ? ({ '--board-option-color': option.color } as CSSProperties)
                  : undefined
              }
            >
              <span className={styles.fieldOptionLabel}>{option?.label ?? key}</span>
              {state !== 'live' ? (
                <span className={styles.fieldOptionMarker}>{optionT(`marker.${state}`)}</span>
              ) : null}
            </span>
          )
        })}
      </span>
    )
  }

  if (field.field_type === 'checkbox' && typeof value?.boolean === 'boolean') {
    return (
      <Checkbox
        checked={value.boolean}
        disabled
        aria-label={valueT(value.boolean ? 'yes' : 'no')}
      />
    )
  }

  return (
    <BoardFieldValueDisplay
      fieldType={field.field_type}
      config={field.config_json}
      value={value}
      options={presentationOptions}
    />
  )
}
