'use client'

import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import { useTranslations } from 'next-intl'
import {
  BOARD_NUMERIC_UNIT_CONFIG_KEY,
  normalizeBoardFieldFormatConfig,
  type BoardFieldFormat,
  BOARD_RELATION_TARGET_ENTITY_TYPES_CONFIG_KEY,
  boardFieldIsRelation,
  boardFieldSupportsOptions,
  type BoardEntityField,
  type BoardEntityFieldType,
  type BoardFieldScope,
} from '@sara/contracts'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Button,
  ColorChoice,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
} from '@/design-system'
import {
  archiveBoardField,
  BoardFieldApiRequestError,
  createBoardField,
  replaceBoardFieldOptions,
  updateBoardField,
  type BoardFieldOptionInput,
  type BoardFieldWriteResult,
  type CreateBoardFieldInput,
} from '@/lib/api/board-fields'
import {
  archiveObjectField,
  createObjectField,
  ObjectApiRequestError,
  replaceObjectFieldOptions,
  updateObjectField,
} from '@/lib/api/objects'
import {
  BOARD_OPTION_COLOR_CHOICES,
  BoardFieldPropertyIcon,
  getBoardOptionColorChoice,
} from '@/features/tasks/panes/detail/BoardFieldPropertyValue'
import { BOARD_OPTION_SWATCHES } from './boardOptionSwatches'
import { OptionSelect } from './OptionSelect'
import styles from './BoardFieldAuthoringDialog.module.css'

type OptionDraft = BoardFieldOptionInput & { readonly id: string; readonly sourceKey?: string }
type Confirmation = 'archive' | null

const PROPERTY_TYPES = [
  'text',
  'number',
  'select',
  'multi_select',
  'date',
  'user',
  'checkbox',
  'url',
  'relation',
] as const satisfies readonly BoardEntityFieldType[]

function stableKey(name: string, suffix = crypto.randomUUID().slice(0, 8)): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return `${slug || 'field'}_${suffix}`
}

function optionPayload(options: readonly OptionDraft[]): BoardFieldOptionInput[] {
  return options.map(({ key, label, color, is_default }, sort_order) => ({
    key,
    label: label.trim(),
    color: color ?? null,
    sort_order,
    is_default: is_default ?? false,
  }))
}

function activeFieldOptions(field: BoardEntityField | undefined): OptionDraft[] {
  return (field?.options ?? [])
    .filter((option) => option.archived_at === null)
    .sort((left, right) => left.sort_order - right.sort_order)
    .map(({ key, label, color, is_default }) => ({
      id: key,
      key,
      label,
      color,
      is_default,
    }))
}

function duplicateFieldOptions(field: BoardEntityField): OptionDraft[] {
  return activeFieldOptions(field).map((option) => ({
    ...option,
    id: crypto.randomUUID(),
    key: stableKey(option.key),
    sourceKey: option.key,
  }))
}

function duplicateDefaultValue(
  field: BoardEntityField | undefined,
  options: readonly OptionDraft[]
): { readonly isValid: boolean; readonly value: unknown } {
  if (!field) return { isValid: true, value: undefined }
  const value = field.default_value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { isValid: true, value }
  }

  const keyMap = new Map(
    options.flatMap((option) => (option.sourceKey ? [[option.sourceKey, option.key] as const] : []))
  )
  const source = value as Record<string, unknown>
  let isValid = true
  let copy = source
  if (typeof source.option_key === 'string') {
    const optionKey = keyMap.get(source.option_key)
    if (optionKey) copy = { ...copy, option_key: optionKey }
    else isValid = false
  }
  if (Array.isArray(source.option_keys)) {
    const optionKeys = source.option_keys.map((sourceKey) => {
      if (typeof sourceKey !== 'string') return sourceKey
      const optionKey = keyMap.get(sourceKey)
      if (!optionKey) {
        isValid = false
        return sourceKey
      }
      return optionKey
    })
    copy = { ...copy, option_keys: optionKeys }
  }
  return { isValid, value: copy }
}

function optionFingerprint(options: readonly OptionDraft[]): string {
  return JSON.stringify(optionPayload(options))
}

function isChooserType(type: BoardEntityFieldType): type is (typeof PROPERTY_TYPES)[number] {
  return (PROPERTY_TYPES as readonly BoardEntityFieldType[]).includes(type)
}

export function canDuplicateField(
  field: BoardEntityField,
  boardId: string | null,
  entityTypeId: string,
  titleFieldId: string | null | undefined
): boolean {
  return (
    titleFieldId !== undefined &&
    field.id !== titleFieldId &&
    field.entity_type_id === entityTypeId &&
    field.board_id === (field.scope === 'board_membership' ? boardId : null) &&
    !field.is_system &&
    field.native_column === null &&
    isChooserType(field.field_type)
  )
}

/** Archive follows the canonical schema rules and is not limited to types in the create chooser. */
export function canArchiveField(
  field: BoardEntityField,
  boardId: string | null,
  entityTypeId: string,
  titleFieldId: string | null | undefined
): boolean {
  return (
    field.id !== titleFieldId &&
    field.entity_type_id === entityTypeId &&
    field.board_id === (field.scope === 'board_membership' ? boardId : null) &&
    !field.is_system &&
    field.native_column === null
  )
}

export type BoardFieldAuthoringDialogProps = (
  | { readonly boardId: string; readonly objectTypeKey?: never }
  | { readonly boardId?: never; readonly objectTypeKey: string }
) & {
  readonly entityTypeId: string
  /** Generic attributes belong to the object; a Board-local lane must opt in explicitly. */
  readonly initialScope?: BoardFieldScope
  /** Board columns author one board-local select, without global attribute/type controls. */
  readonly columnStatus?: boolean
  /** Confirmed native-column copy; Core seeds existing card cells in the same transaction. */
  readonly nativeTaskStatusSeed?: {
    readonly name: string
    readonly options: readonly BoardFieldOptionInput[]
  }
  /** Set for a custom-record schema so the dialog describes its actual entity type. */
  readonly entityTypeName?: string
  /** The read version used by canonical Board-local option replacement. */
  readonly schemaVersion?: number
  /** A supported source whose configuration should seed the normal create flow. */
  readonly duplicateField?: BoardEntityField
  /** Required when duplicating so entity title fields can be refused explicitly. */
  readonly titleFieldId?: string | null
  /** Opens the existing archive confirmation immediately for an action-sheet delete request. */
  readonly confirmArchiveOnOpen?: boolean
  readonly field?: BoardEntityField
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onSaved: (result: BoardFieldWriteResult, field?: BoardEntityField) => void
}

/** One canonical Board field sheet; edit keeps the saved type and scope immutable. */
export function BoardFieldAuthoringDialog({
  boardId,
  objectTypeKey,
  entityTypeId,
  initialScope = 'object',
  columnStatus = false,
  nativeTaskStatusSeed,
  entityTypeName,
  schemaVersion,
  duplicateField,
  titleFieldId,
  confirmArchiveOnOpen = false,
  field,
  open,
  onOpenChange,
  onSaved,
}: BoardFieldAuthoringDialogProps) {
  const t = useTranslations('boards.query.fieldAuthoring')
  const optionOrderT = useTranslations('boards.query.laneOptions')
  const fieldTypes = useTranslations('boards.query.fieldPicker.fieldTypes')
  const id = useId()
  const nameInput = useRef<HTMLInputElement>(null)
  const schemaVersionRef = useRef(schemaVersion)
  const originalOptionsFingerprint = useRef('[]')
  const optionRetry = useRef<{ fingerprint: string; version: number; key: string } | null>(null)
  const retry = useRef<{ intent: 'create' | 'update' | 'archive'; key: string } | null>(null)
  const duplicateMode = !field && duplicateField !== undefined
  const duplicateSource =
    duplicateMode &&
    duplicateField &&
    canDuplicateField(duplicateField, boardId ?? null, entityTypeId, titleFieldId)
      ? duplicateField
      : undefined
  const duplicateInitialName = duplicateSource
    ? `${duplicateSource.name} ${t('duplicateNameSuffix')}`
    : ''
  const [step, setStep] = useState<'types' | 'details'>('types')
  const [name, setName] = useState(field?.name ?? '')
  const [fieldType, setFieldType] = useState<BoardEntityFieldType>(field?.field_type ?? 'text')
  const [scope, setScope] = useState<BoardFieldScope>(field?.scope ?? initialScope)
  const [relationTargetType, setRelationTargetType] = useState('')
  const [displayFormat, setDisplayFormat] = useState<BoardFieldFormat>('plain')
  const [decimals, setDecimals] = useState('')
  const [formatDirty, setFormatDirty] = useState(false)
  const [currency, setCurrency] = useState('EUR')
  const [options, setOptions] = useState<OptionDraft[]>([])
  const [keySuffix, setKeySuffix] = useState(() => crypto.randomUUID().slice(0, 8))
  const [confirmation, setConfirmation] = useState<Confirmation>(() =>
    open && confirmArchiveOnOpen && field ? 'archive' : null
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogTitle = entityTypeName
    ? field
      ? t('editPropertyOnEntityTitle', { entityType: entityTypeName })
      : duplicateMode
        ? t('duplicateTitle')
        : t('createPropertyOnEntityTitle', { entityType: entityTypeName })
    : field
      ? t('editPropertyTitle')
      : duplicateMode
        ? t('duplicateTitle')
        : t('createPropertyTitle')

  useEffect(() => {
    retry.current = null
    optionRetry.current = null
    if (!open) return
    const startingOptions = field
      ? activeFieldOptions(field)
      : duplicateSource
        ? duplicateFieldOptions(duplicateSource)
        : (nativeTaskStatusSeed?.options.map((option) => ({ ...option, id: option.key })) ?? [])
    setStep(field || duplicateSource || duplicateMode || columnStatus ? 'details' : 'types')
    setName(field?.name ?? nativeTaskStatusSeed?.name ?? duplicateInitialName)
    setFieldType(
      field?.field_type ?? duplicateSource?.field_type ?? (columnStatus ? 'select' : 'text')
    )
    setScope(
      field?.scope ?? duplicateSource?.scope ?? (columnStatus ? 'board_membership' : initialScope)
    )
    setRelationTargetType('')
    setFormatDirty(false)
    const startingConfig = field?.config_json ?? duplicateSource?.config_json ?? {}
    const configuredUnit = startingConfig[BOARD_NUMERIC_UNIT_CONFIG_KEY]
    setDisplayFormat((startingConfig.format as BoardFieldFormat | undefined) ??
      (configuredUnit && typeof configuredUnit === 'object' && 'kind' in configuredUnit && configuredUnit.kind === 'minor_units' ? 'currency' : 'plain'))
    setDecimals(typeof startingConfig.decimals === 'number' ? String(startingConfig.decimals) : '')
    if (
      configuredUnit &&
      typeof configuredUnit === 'object' &&
      'kind' in configuredUnit &&
      configuredUnit.kind === 'minor_units'
    ) {
      setCurrency(
        'currency' in configuredUnit && typeof configuredUnit.currency === 'string'
          ? configuredUnit.currency
          : 'EUR'
      )
    } else {
      setCurrency('EUR')
    }
    setOptions(startingOptions)
    setKeySuffix(crypto.randomUUID().slice(0, 8))
    setConfirmation(confirmArchiveOnOpen && field ? 'archive' : null)
    setError(null)
    schemaVersionRef.current = schemaVersion
    originalOptionsFingerprint.current = optionFingerprint(startingOptions)
  }, [
    open,
    field,
    duplicateField,
    duplicateSource,
    duplicateMode,
    duplicateInitialName,
    entityTypeId,
    initialScope,
    columnStatus,
    nativeTaskStatusSeed,
    boardId,
    objectTypeKey,
    titleFieldId,
    confirmArchiveOnOpen,
    entityTypeName,
    schemaVersion,
  ])

  useEffect(() => {
    if (open && step === 'details') nameInput.current?.focus()
  }, [open, step])

  useEffect(() => {
    retry.current = null
    optionRetry.current = null
  }, [
    name,
    fieldType,
    scope,
    relationTargetType,
    displayFormat,
    decimals,
    currency,
    options,
    field?.id,
    duplicateField?.id,
  ])

  const supportsFormat = (fieldType === 'number' || fieldType === 'text') && !field?.is_system
  const selectedFormat: BoardFieldFormat = fieldType === 'number'
    ? displayFormat === 'phone' ? 'plain' : displayFormat
    : displayFormat === 'phone' ? 'phone' : 'plain'
  function formatConfig(): Record<string, unknown> {
    const { decimals: _decimals, ...base } = field?.config_json ?? duplicateSource?.config_json ?? {}
    const unit = base[BOARD_NUMERIC_UNIT_CONFIG_KEY]
    return normalizeBoardFieldFormatConfig(fieldType, {
      ...base, format: selectedFormat,
      ...(fieldType === 'number' && decimals !== '' ? { decimals: Number(decimals) } : {}),
      ...(selectedFormat === 'currency' ? {
        [BOARD_NUMERIC_UNIT_CONFIG_KEY]: {
          kind: 'minor_units', currency,
          scale: unit && typeof unit === 'object' && 'kind' in unit && unit.kind === 'minor_units' && 'scale' in unit ? unit.scale : 0,
        },
      } : {}),
    })
  }
  const supportsOptions = boardFieldSupportsOptions(fieldType)
  const canEditExistingOptions =
    !field ||
    (schemaVersion !== undefined &&
      (objectTypeKey !== undefined || field.scope === 'board_membership'))
  const labels = options.map((option) => option.label.trim())
  const clonedDefault = duplicateDefaultValue(duplicateSource, options)
  const validOptions =
    !supportsOptions ||
    (options.length > 0 &&
      labels.every(Boolean) &&
      new Set(labels.map((label) => label.toLocaleLowerCase())).size === options.length &&
      options.filter((option) => option.is_default).length <= 1)
  const valid = Boolean(name.trim()) && validOptions && clonedDefault.isValid
  const currentOptionsFingerprint = optionFingerprint(options)
  const optionsChanged = currentOptionsFingerprint !== originalOptionsFingerprint.current
  const saveDisabled =
    !valid ||
    pending ||
    Boolean(field && !formatDirty && name.trim() === field.name && (!optionsChanged || !canEditExistingOptions))

  function chooseType(type: BoardEntityFieldType) {
    setFieldType(type)
    setScope(type === 'relation' || objectTypeKey ? 'object' : initialScope)
    setError(null)
    setStep('details')
  }

  function addOption() {
    setOptions((current) => [
      ...current,
      {
        id: crypto.randomUUID(),
        key: stableKey('option'),
        label: '',
        color: BOARD_OPTION_COLOR_CHOICES[0].value,
        is_default: false,
      },
    ])
  }

  function moveOption(index: number, offset: -1 | 1) {
    const target = index + offset
    if (target < 0 || target >= options.length) return
    setOptions((current) => {
      const next = [...current]
      ;[next[index], next[target]] = [next[target]!, next[index]!]
      return next
    })
    setError(null)
  }

  function changeOption(optionId: string, patch: Partial<OptionDraft>) {
    setOptions((current) =>
      current.map((option) => (option.id === optionId ? { ...option, ...patch } : option))
    )
    setError(null)
  }

  async function submit(intent: 'create' | 'update' | 'archive') {
    if (objectTypeKey && schemaVersionRef.current === undefined) {
      setError(t('errors.invalid'))
      return
    }
    if (intent === 'create' && duplicateMode && !duplicateSource) {
      setError(t('errors.invalid'))
      return
    }
    const idempotencyKey =
      retry.current?.intent === intent ? retry.current.key : crypto.randomUUID()
    retry.current = { intent, key: idempotencyKey }
    setPending(true)
    setError(null)
    try {
      let result: BoardFieldWriteResult
      let savedField: BoardEntityField | undefined
      if (intent === 'create') {
        const fieldKey = stableKey(name, keySuffix)
        const createInput = {
          entity_type_id: entityTypeId,
          ...(nativeTaskStatusSeed ? { seed_from_task_status: true as const } : {}),
          key: fieldKey,
          name: name.trim(),
          field_type: fieldType,
          scope,
          ...(duplicateSource
            ? {
                description: duplicateSource.description,
                is_required: duplicateSource.is_required,
                is_unique: duplicateSource.is_unique,
                default_value: clonedDefault.value,
                validation_json: duplicateSource.validation_json,
                config_json: duplicateSource.config_json,
              }
            : {
                is_required: false,
                is_unique: false,
                ...(fieldType === 'relation' && relationTargetType
                    ? {
                        config_json: {
                          [BOARD_RELATION_TARGET_ENTITY_TYPES_CONFIG_KEY]: [relationTargetType],
                        },
                      }
                    : {}),
              }),
          ...(supportsFormat && formatDirty ? { config_json: formatConfig() } : {}),
          ...(supportsOptions ? { options: optionPayload(options) } : {}),
        } satisfies CreateBoardFieldInput
        result = objectTypeKey
          ? await createObjectField(
              entityTypeId,
              createInput,
              schemaVersionRef.current!,
              idempotencyKey
            )
          : await createBoardField(boardId!, createInput, idempotencyKey)
        savedField = result.fields?.find((entry) => entry.key === fieldKey)
      } else if (intent === 'update' && field) {
        let latestResult: BoardFieldWriteResult | undefined
        if (
          supportsOptions &&
          canEditExistingOptions &&
          optionsChanged &&
          schemaVersionRef.current !== undefined
        ) {
          const payload = optionPayload(options)
          const fingerprint = JSON.stringify(payload)
          const expectedVersion = schemaVersionRef.current
          if (
            optionRetry.current?.fingerprint !== fingerprint ||
            optionRetry.current.version !== expectedVersion
          ) {
            optionRetry.current = {
              fingerprint,
              version: expectedVersion,
              key: crypto.randomUUID(),
            }
          }
          latestResult = objectTypeKey
            ? await replaceObjectFieldOptions(
                field.id,
                expectedVersion,
                payload,
                optionRetry.current.key
              )
            : await replaceBoardFieldOptions(
                boardId!,
                field.id,
                expectedVersion,
                payload,
                optionRetry.current.key
              )
          schemaVersionRef.current = latestResult.entity_type.schema_version
          originalOptionsFingerprint.current = fingerprint
          optionRetry.current = null
        }
        const config = supportsFormat && formatDirty ? formatConfig() : undefined
        const configChanged = formatDirty && config !== undefined && JSON.stringify(config) !== JSON.stringify(field.config_json)
        if (name.trim() !== field.name || configChanged) {
          latestResult = objectTypeKey
            ? await updateObjectField(
                field.id,
                { name: name.trim(), ...(configChanged ? { config_json: config } : {}) },
                schemaVersionRef.current!,
                idempotencyKey
              )
            : await updateBoardField(boardId!, field.id, { name: name.trim(), ...(configChanged ? { config_json: config } : {}) }, idempotencyKey)
        }
        if (!latestResult) {
          setPending(false)
          return
        }
        result = latestResult
        savedField = result.fields?.find((entry) => entry.id === field.id) ?? field
      } else if (intent === 'archive' && field) {
        result = objectTypeKey
          ? await archiveObjectField(field.id, schemaVersionRef.current!, idempotencyKey)
          : await archiveBoardField(boardId!, field.id, idempotencyKey)
        savedField = result.fields?.find((entry) => entry.id === field.id) ?? field
      } else {
        return
      }
      retry.current = null
      setConfirmation(null)
      onSaved(result, savedField)
      onOpenChange(false)
    } catch (cause) {
      setConfirmation(null)
      setError(
        cause instanceof BoardFieldApiRequestError
          ? t(`errors.${cause.kind}`)
          : cause instanceof ObjectApiRequestError && cause.status === 409
            ? t('errors.conflict')
            : t('errors.server')
      )
    } finally {
      setPending(false)
    }
  }

  const renderOptions = () => (
    <fieldset className={styles.options}>
      <legend className={styles.optionsLegend}>
        {fieldType === 'multi_select' ? t('tags') : t('categoryOptions')}
      </legend>
      <ul className={styles.optionList}>
        {options.map((option, index) => {
          const colorChoice = getBoardOptionColorChoice(option.color)
          return (
            <li className={styles.optionRow} key={option.id}>
              <span
                aria-hidden="true"
                className={`${styles.optionPreview} ${colorChoice?.className ?? ''}`}
                data-option-color={colorChoice?.id}
                style={
                  option.color && !colorChoice
                    ? ({ '--board-option-color': option.color } as CSSProperties)
                    : undefined
                }
              >
                {option.label}
              </span>
              <Input
                aria-label={t('optionLabel', { number: index + 1 })}
                autoComplete="off"
                maxLength={120}
                value={option.label}
                placeholder={t('optionPlaceholder')}
                disabled={pending || !canEditExistingOptions}
                onChange={(event) => changeOption(option.id, { label: event.target.value })}
              />
              <ColorChoice
                className={styles.colorChoices}
                disabled={pending || !canEditExistingOptions}
                label={t('optionColor', { number: index + 1 })}
                onValueChange={(id) =>
                  changeOption(option.id, {
                    color: BOARD_OPTION_COLOR_CHOICES.find((color) => color.id === id)?.value ?? null,
                  })
                }
                options={BOARD_OPTION_COLOR_CHOICES.map((color) => ({
                  value: color.id,
                  label: t(`colors.${color.id}`),
                  swatch: BOARD_OPTION_SWATCHES[color.id],
                }))}
                value={colorChoice?.id ?? null}
              />
              {canEditExistingOptions ? (
                <div className={styles.optionActions}>
                  <div className={styles.optionOrderControls}>
                    <Button
                      aria-label={optionOrderT('moveUp', { name: option.label || index + 1 })}
                      disabled={pending || index === 0}
                      iconOnly
                      icon="navigation.chevronUp"
                      onClick={() => moveOption(index, -1)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    />
                    <Button
                      aria-label={optionOrderT('moveDown', { name: option.label || index + 1 })}
                      disabled={pending || index === options.length - 1}
                      iconOnly
                      icon="action.expand"
                      onClick={() => moveOption(index, 1)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    />
                  </div>
                  <Button
                    aria-label={t('removeOptionNamed', { name: option.label || index + 1 })}
                    iconOnly
                    icon="action.close"
                    disabled={pending}
                    onClick={() =>
                      setOptions((current) => current.filter((entry) => entry.id !== option.id))
                    }
                    size="xs"
                    type="button"
                    variant="ghost"
                  />
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
      {canEditExistingOptions ? (
        <Button
          align="start"
          leadingIcon="action.create"
          onClick={addOption}
          size="sm"
          type="button"
          variant="ghost"
        >
          {t('addOption')}
        </Button>
      ) : (
        <p className={styles.readOnlyNote}>{t('optionsReadOnly')}</p>
      )}
    </fieldset>
  )

  return (
    <>
      <Dialog
        open={open && confirmation === null}
        onOpenChange={(next) => !pending && onOpenChange(next)}
      >
        <DialogContent
          title={dialogTitle}
          description={t(
            field
              ? 'sheetEditDescription'
              : duplicateMode
                ? 'duplicateDescription'
                : 'sheetDescription'
          )}
          closeLabel={t('close')}
        >
          {duplicateMode && !duplicateSource ? (
            <Alert tone="danger" icon="status.danger" description={t('errors.invalid')} />
          ) : step === 'types' && !field ? (
            <section className={styles.typeStep} aria-labelledby={`${id}-choose-type`}>
              <h2 className={styles.stepTitle} id={`${id}-choose-type`}>
                {t('chooseType')}
              </h2>
              <div className={styles.typeList}>
                {PROPERTY_TYPES.map((type) => (
                  <Button
                    align="start"
                    key={type}
                    leadingAvatar={<BoardFieldPropertyIcon fieldType={type} className={styles.typeIcon} />}
                    onClick={() => chooseType(type)}
                    trailingIcon="navigation.forward"
                    variant="neutral"
                  >
                    {t(`typeChoices.${type}`)}
                  </Button>
                ))}
              </div>
            </section>
          ) : (
            <form
              className={styles.detailsStep}
              onSubmit={(event) => {
                event.preventDefault()
                if (!valid || pending) return
                void submit(field ? 'update' : 'create')
              }}
            >
              <div className={styles.selectedType}>
                <BoardFieldPropertyIcon fieldType={fieldType} className={styles.typeIcon} />
                <span>
                  {isChooserType(fieldType) ? t(`typeChoices.${fieldType}`) : fieldTypes(fieldType)}
                </span>
                {!field && !duplicateMode && !columnStatus ? (
                  <Button
                    className={styles.changeType}
                    disabled={pending}
                    onClick={() => setStep('types')}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {t('changeType')}
                  </Button>
                ) : null}
              </div>
              <Field label={t('propertyName')}>
                <Input
                  autoComplete="off"
                  autoFocus
                  disabled={pending}
                  id={`${id}-name`}
                  maxLength={120}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t('namePlaceholder')}
                  ref={nameInput}
                  required
                  value={name}
                />
              </Field>
              {!field &&
              !duplicateMode &&
              !columnStatus &&
              !objectTypeKey &&
              fieldType !== 'relation' ? (
                <OptionSelect<BoardFieldScope>
                  label={t('attributeScope')}
                  size="md"
                  disabled={pending}
                  value={scope}
                  onChange={setScope}
                  options={[
                    { value: 'object', label: t('attributeScopeObject') },
                    { value: 'board_membership', label: t('attributeScopeBoard') },
                  ]}
                />
              ) : null}
              {fieldType === 'relation' && !duplicateMode ? (
                <OptionSelect
                  label={t('relationTarget')}
                  size="md"
                  disabled={pending}
                  onChange={(next) => setRelationTargetType(next === 'any' ? '' : next)}
                  value={relationTargetType || 'any'}
                  options={[
                    { value: 'any', label: t('anyRelationTarget') },
                    { value: 'contact', label: t('contactRelationTarget') },
                  ]}
                />
              ) : null}
              {supportsFormat ? (
                <>
                  <OptionSelect<BoardFieldFormat>
                    id={`${id}-display-format`}
                    label={t('displayFormat')}
                    size="md"
                    value={selectedFormat}
                    disabled={pending}
                    onChange={(next) => {
                      setDisplayFormat(next)
                      setFormatDirty(true)
                    }}
                    options={[
                      { value: 'plain', label: t('formatPlain') },
                      ...(fieldType === 'number'
                        ? [
                            { value: 'currency' as const, label: t('formatCurrency') },
                            { value: 'percent' as const, label: t('formatPercent') },
                          ]
                        : [{ value: 'phone' as const, label: t('formatPhone') }]),
                    ]}
                  />
                  {selectedFormat === 'currency' ? (
                    <OptionSelect
                      id={`${id}-currency`}
                      label={t('currency')}
                      size="md"
                      value={currency}
                      disabled={pending}
                      onChange={(next) => {
                        setCurrency(next)
                        setFormatDirty(true)
                      }}
                      options={[...new Set([currency, 'EUR', 'USD', 'CHF'])]
                        .filter(Boolean)
                        .map((code) => ({ value: code, label: code }))}
                    />
                  ) : null}
                  {fieldType === 'number' ? (
                    <Field label={t('decimalPlaces')}>
                      <Input
                        id={`${id}-decimals`}
                        type="number"
                        min={0}
                        max={20}
                        step={1}
                        disabled={pending}
                        value={decimals}
                        onChange={(event) => {
                          setDecimals(event.target.value)
                          setFormatDirty(true)
                        }}
                      />
                    </Field>
                  ) : null}
                </>
              ) : null}
              {supportsOptions ? renderOptions() : null}
              {duplicateSource && !clonedDefault.isValid ? (
                <Alert tone="danger" icon="status.danger" description={t('errors.invalid')} />
              ) : null}
              {error ? (
                <Alert tone="danger" icon="status.danger" description={error} />
              ) : null}
              <DialogFooter>
                {field &&
                field.archived_at === null &&
                canArchiveField(field, boardId ?? null, entityTypeId, titleFieldId) ? (
                  <Button
                    disabled={pending}
                    onClick={() => setConfirmation('archive')}
                    type="button"
                    variant="danger"
                  >
                    {t('archive')}
                  </Button>
                ) : null}
                <Button
                  disabled={pending}
                  onClick={() => onOpenChange(false)}
                  type="button"
                  variant="ghost"
                >
                  {t('cancel')}
                </Button>
                <Button
                  disabled={saveDisabled}
                  loading={pending}
                  title={!validOptions ? t('optionsInvalid') : undefined}
                  type="submit"
                >
                  {field ? t('saveChanges') : t('createProperty')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={confirmation === 'archive'}
        onOpenChange={(next) => {
          if (!next && !pending) setConfirmation(null)
        }}
      >
        {confirmation === 'archive' ? (
          <AlertDialogContent
            title={t('confirmArchiveTitle')}
            verb={t('confirmArchiveVerb')}
            target={t('confirmArchiveTarget', { name: field?.name ?? '' })}
            consequence={t('confirmArchiveConsequence')}
            cancelLabel={t('cancel')}
            confirmLabel={t('archive')}
            confirmDisabled={pending}
            onConfirm={(event) => {
              event.preventDefault()
              void submit('archive')
            }}
          />
        ) : null}
      </AlertDialog>
    </>
  )
}
