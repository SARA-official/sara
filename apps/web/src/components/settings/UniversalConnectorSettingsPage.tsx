'use client'

import { Suspense, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Field,
  Input,
  Label,
  ListRow,
  PageHeader,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  useToast,
  type BadgeProps,
} from '@/design-system'
import { IntegrationCallbackBanner } from './IntegrationCallbackBanner'
import { ConnectorCatalog } from './ConnectorCatalog'
import { ConnectionDeleteDialog } from './ConnectionDeleteDialog'
import { FoldCard } from './IntegrationFoldCard'
import { useConnectionTrash } from './useConnectionTrash'
import styles from './UniversalConnectorSettingsPage.module.css'
import { useHats } from '@/lib/hat-context'
import {
  activateUconnectorResource,
  assessUconnectorOperationEffects,
  applyUconnectorSetupRun,
  cancelUconnectorWriteRequest,
  cancelUconnectorSyncRun,
  createUconnectorConnection,
  createUconnectorSetupRun,
  createUconnectorWriteRequest,
  deleteUconnectorConnection,
  discoverUconnectorConnection,
  exportUconnectorBundle,
  exportUconnectorSetupRecipe,
  exportUconnectorSetupTraceJsonl,
  getUconnectorRecord,
  getUconnectorResourceActivation,
  getUconnectorSyncEstimate,
  importUconnectorBundle,
  importUconnectorSetupRecipe,
  listUconnectorSetupRuns,
  listUconnectorConnections,
  listUconnectorResources,
  listUconnectorWriteRequests,
  proposeUconnectorWritePayload,
  previewUconnectorWriteRequest,
  previewUconnectorResource,
  queryUconnectorRecords,
  runUconnectorSetupRun,
  setUconnectorOperationEffectAuthorization,
  syncUconnectorResource,
  testUconnectorConnection,
  updateUconnectorConnection,
  type UconnectorActivationBundle,
  type UconnectorAuthMode,
  type UconnectorConnection,
  type UconnectorConnectionInput,
  type UconnectorHttpMethod,
  type UconnectorRecord,
  type UconnectorRecordDetail,
  type UconnectorRecordFieldFilterOperator,
  type UconnectorResource,
  type UconnectorResourceOperation,
  type UconnectorRecipeImportResult,
  type UconnectorSetupRun,
  type UconnectorSyncEstimate,
  type UconnectorSyncRun,
  type UconnectorWritePayloadProposal,
  type UconnectorWriteOperationRole,
  type UconnectorWriteRequest,
} from '@/lib/api/uconnector'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface FormState {
  display_name: string
  base_url: string
  auth_mode: UconnectorAuthMode
  auth_header_name: string
  auth_query_param_name: string
  auth_value_template: string
  api_key: string
  openapi_url: string
  postman_url: string
  docs_url: string
  mcp_url: string
  hat_ids: string[]
}

interface ActivationFormState {
  external_id_path: string
  display_path: string
  object_type: string
  list_method: UconnectorHttpMethod
  list_path: string
  list_response_root_path: string
  create_method: UconnectorHttpMethod
  create_path: string
  update_method: UconnectorHttpMethod
  update_path: string
  comment_method: UconnectorHttpMethod
  comment_path: string
  delete_method: UconnectorHttpMethod
  delete_path: string
  date_start_param: string
  date_end_param: string
  page_param: string
  page_size_param: string
  page_size: string
  response_root_path: string
  max_pages: string
  sync_config_json: string
  field_maps_json: string
}

interface WriteFormState {
  operation_role: UconnectorWriteOperationRole
  record_id: string
  target_external_id: string
  payload_json: string
}

interface SetupFormState {
  target_use_case: string
  static_headers_json: string
}

interface RecipeImportFormState {
  recipe_json: string
  use_connection_form: boolean
}

function runTone(status: string): BadgeProps['tone'] {
  if (status === 'failed') return 'danger'
  return status === 'completed' || status === 'applied' ? 'success' : 'neutral'
}

/** The record list needs a value for "none"; the form keeps an empty string. */
const NO_RECORD = 'none'

const emptyForm: FormState = {
  display_name: '',
  base_url: '',
  auth_mode: 'api_key_header',
  auth_header_name: 'x-api-key',
  auth_query_param_name: 'api_token',
  auth_value_template: '',
  api_key: '',
  openapi_url: '',
  postman_url: '',
  docs_url: '',
  mcp_url: '',
  hat_ids: [],
}

const emptyWriteForm: WriteFormState = {
  operation_role: 'create',
  record_id: '',
  target_external_id: '',
  payload_json: '{\n  \n}',
}

const emptySetupForm: SetupFormState = {
  target_use_case: '',
  static_headers_json: '{\n  \n}',
}

const emptyRecipeImportForm: RecipeImportFormState = {
  recipe_json: '{\n  \n}',
  use_connection_form: true,
}

/** Translator of `settings.universalConnector`; helpers outside the component receive it. */
export type ConnectorTranslator = ReturnType<typeof useTranslations>

export interface UconnectorConnectionHealthView {
  overallStatus: UconnectorConnection['overall_status']
  label: string
  badgeTone: BadgeProps['tone']
  credentialLabel: string
  verificationLabel: string
  summary: string
  action: string | null
}

const CONNECTION_HEALTH: Record<
  UconnectorConnection['overall_status'],
  { badgeTone: BadgeProps['tone']; hasAction: boolean }
> = {
  credentials_required: { badgeTone: 'neutral', hasAction: true },
  verification_required: { badgeTone: 'neutral', hasAction: true },
  verifying: { badgeTone: 'info', hasAction: false },
  connected: { badgeTone: 'success', hasAction: false },
  limited_permissions: { badgeTone: 'danger', hasAction: true },
  authentication_failed: { badgeTone: 'danger', hasAction: true },
  unreachable: { badgeTone: 'danger', hasAction: true },
  verification_stale: { badgeTone: 'neutral', hasAction: true },
  degraded: { badgeTone: 'danger', hasAction: true },
  paused: { badgeTone: 'neutral', hasAction: true },
}

function effectiveConnectionStatus(
  connection: UconnectorConnection
): UconnectorConnection['overall_status'] {
  if (connection.status === 'paused' || connection.overall_status === 'paused') return 'paused'
  if (connection.credential_present !== true) return 'credentials_required'

  if (connection.overall_status === 'connected') {
    if (connection.health?.auth_state !== 'verified') return 'verification_required'
    if (
      connection.health.verified_revision !== null &&
      connection.health.verified_revision !== connection.credential_revision
    ) {
      return 'verification_required'
    }
  }

  return connection.overall_status || 'verification_required'
}

export function getUconnectorConnectionHealthView(
  connection: UconnectorConnection,
  t: ConnectorTranslator
): UconnectorConnectionHealthView {
  const overallStatus = effectiveConnectionStatus(connection)
  const { badgeTone, hasAction } = CONNECTION_HEALTH[overallStatus]
  return {
    overallStatus,
    credentialLabel: t(
      connection.credential_present ? 'page.credentialStored' : 'page.credentialMissing'
    ),
    label: t(`page.health.${overallStatus}.label`),
    badgeTone,
    verificationLabel: t(`page.health.${overallStatus}.verification`),
    summary: t(`page.health.${overallStatus}.summary`),
    action: hasAction ? t(`page.health.${overallStatus}.action`) : null,
  }
}

export function getUconnectorCredentialInputCopy(
  connection: UconnectorConnection | null,
  t: ConnectorTranslator
): {
  placeholder: string
  help: string
} {
  if (!connection) {
    return {
      placeholder: t('page.apiKeyPlaceholder'),
      help: t('page.apiKeyHelpNew'),
    }
  }
  if (connection.credential_present === true) {
    return {
      placeholder: t('page.apiKeyReplacePlaceholder'),
      help: t('page.apiKeyHelpStored'),
    }
  }
  return {
    placeholder: t('page.apiKeyPlaceholder'),
    help: t('page.apiKeyHelpMissing'),
  }
}

function formatHealthTimestamp(
  value: string | null,
  emptyLabel: string,
  t: ConnectorTranslator,
  locale: string
): string {
  if (!value) return emptyLabel
  const timestamp = new Date(value)
  if (Number.isNaN(timestamp.getTime())) return t('page.unknown')
  return timestamp.toLocaleString(locale)
}

const OPERATION_EFFECT_MESSAGE_KEYS = {
  read: 'effects.read',
  create_draft: 'effects.createDraft',
  change: 'effects.change',
  irreversible: 'effects.irreversible',
  send_to_third_parties: 'effects.sendToThirdParties',
  delete: 'effects.delete',
  unknown: 'effects.unknown',
} as const

function formatAssessmentDate(value: string | null, locale: string, unavailable: string): string {
  if (!value) return unavailable
  const timestamp = new Date(value)
  if (Number.isNaN(timestamp.getTime())) return unavailable
  return timestamp.toLocaleDateString(locale)
}

function operationAuthorizationReasonKey(operation: UconnectorResourceOperation) {
  const assessment = operation.effect_assessment
  if (!assessment) return 'operation.reason.notAssessed' as const
  if (assessment.effects.includes('unknown')) {
    return 'operation.reason.unknown' as const
  }
  if (assessment.authorization.enabled) {
    return assessment.effects.some(
      (effect) => effect === 'irreversible' || effect === 'send_to_third_parties'
    )
      ? ('operation.reason.dangerousEnabled' as const)
      : ('operation.reason.enabled' as const)
  }
  if (assessment.effects.includes('irreversible')) {
    return 'operation.reason.irreversibleOff' as const
  }
  if (assessment.effects.includes('send_to_third_parties')) {
    return 'operation.reason.sendingOff' as const
  }
  return 'operation.reason.off' as const
}

function connectionToForm(connection: UconnectorConnection): FormState {
  return {
    display_name: connection.display_name,
    base_url: connection.base_url,
    auth_mode: connection.auth_mode,
    auth_header_name: connection.auth_header_name ?? '',
    auth_query_param_name: connection.auth_query_param_name ?? '',
    auth_value_template: connection.auth_value_template ?? '',
    api_key: '',
    openapi_url: connection.openapi_url || '',
    postman_url: connection.postman_url || '',
    docs_url: connection.docs_url || '',
    mcp_url: connection.mcp_url || '',
    hat_ids: connection.hat_ids,
  }
}

function cleanNullable(value: string): string | null {
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function trimTrailingSlash(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

function connectionBaseUrl(form: FormState): string {
  return (
    trimTrailingSlash(form.base_url) || maybeParseUrl(form.mcp_url)?.origin || form.mcp_url.trim()
  )
}

function connectionPayload(form: FormState): UconnectorConnectionInput {
  return {
    display_name: form.display_name.trim(),
    base_url: connectionBaseUrl(form),
    auth_mode: form.auth_mode,
    auth_header_name:
      form.auth_mode === 'api_key_header' ? cleanNullable(form.auth_header_name) : null,
    auth_query_param_name:
      form.auth_mode === 'api_key_query' ? cleanNullable(form.auth_query_param_name) : null,
    auth_value_template: form.auth_mode === 'none' ? null : cleanNullable(form.auth_value_template),
    api_key: form.auth_mode === 'none' ? null : cleanNullable(form.api_key),
    openapi_url: cleanNullable(form.openapi_url),
    postman_url: cleanNullable(form.postman_url),
    docs_url: cleanNullable(form.docs_url),
    mcp_url: cleanNullable(form.mcp_url),
    hat_ids: [...form.hat_ids].sort(),
  }
}

function hasConnectionChanges(form: FormState, connection: UconnectorConnection | null): boolean {
  return (
    !connection ||
    JSON.stringify(connectionPayload(form)) !==
      JSON.stringify(connectionPayload(connectionToForm(connection)))
  )
}

// A newly created connection must not inherit another provider's unchanged advanced fields.
// Values the user explicitly replaced stay intact; Core still validates the specification origin.
function setupTargetForm(form: FormState, connection: UconnectorConnection | null): FormState {
  if (!connection) return form
  const previous = maybeParseUrl(connection.mcp_url || connection.base_url)
  const next = maybeParseUrl(form.mcp_url || form.base_url)
  if (!previous || !next || previous.origin === next.origin) return form
  const inherited = connectionToForm(connection)
  const target = { ...form }
  if (target.mcp_url && form.base_url.trim() === inherited.base_url.trim()) target.base_url = ''
  for (const key of [
    'openapi_url',
    'postman_url',
    'docs_url',
    'auth_header_name',
    'auth_query_param_name',
    'auth_value_template',
  ] as const) {
    if (form[key].trim() === inherited[key].trim()) target[key] = emptyForm[key]
  }
  if (!target.mcp_url && form.auth_mode === inherited.auth_mode)
    target.auth_mode = emptyForm.auth_mode
  return target
}

function maybeParseUrl(value: string): URL | null {
  try {
    return new URL(value.trim())
  } catch {
    return null
  }
}

function looksLikeDolibarr(form: FormState, setupForm: SetupFormState): boolean {
  const haystack = [
    form.display_name,
    form.base_url,
    form.openapi_url,
    form.docs_url,
    setupForm.target_use_case,
  ]
    .join(' ')
    .toLowerCase()

  if (haystack.includes('dolibarr')) return true

  const url = maybeParseUrl(form.base_url)
  if (!url) return false
  const path = url.pathname.replace(/\/+$/, '').toLowerCase()
  return path.endsWith('/htdocs') || path.endsWith('/htdocs/api/index.php')
}

function normalizeDolibarrBaseUrl(value: string): string {
  const url = maybeParseUrl(value)
  if (!url) return trimTrailingSlash(value)

  const path = url.pathname.replace(/\/+$/, '')
  const lowerPath = path.toLowerCase()
  if (lowerPath.endsWith('/api/index.php')) {
    url.pathname = path
  } else if (lowerPath.endsWith('/api')) {
    url.pathname = `${path}/index.php`
  } else {
    url.pathname = `${path}/api/index.php`
  }
  url.search = ''
  url.hash = ''
  return trimTrailingSlash(url.toString())
}

function setupAssistantPlan(form: FormState, setupForm: SetupFormState) {
  const mcpUrl = cleanNullable(form.mcp_url)
  const isDolibarr = !mcpUrl && looksLikeDolibarr(form, setupForm)
  const baseUrl = isDolibarr ? normalizeDolibarrBaseUrl(form.base_url) : connectionBaseUrl(form)
  return {
    isDolibarr,
    baseUrl,
    mcpUrl,
    authHeaderName:
      cleanNullable(form.auth_header_name) || (isDolibarr ? 'DOLAPIKEY' : 'x-api-key'),
    openapiUrl:
      cleanNullable(form.openapi_url) ||
      (isDolibarr && baseUrl ? `${baseUrl}/explorer/swagger.json` : null),
  }
}

function reusableSetupConnectionId(
  connection: UconnectorConnection | null,
  plan: ReturnType<typeof setupAssistantPlan>,
  setupForm: SetupFormState
): string | null {
  if (!connection) return null
  const selectedPlan = setupAssistantPlan(connectionToForm(connection), setupForm)
  if (selectedPlan.mcpUrl !== plan.mcpUrl) return null
  return trimTrailingSlash(selectedPlan.baseUrl) === trimTrailingSlash(plan.baseUrl)
    ? connection.id
    : null
}

function findOperation(
  operations: UconnectorResourceOperation[],
  predicate: (operation: UconnectorResourceOperation) => boolean
): UconnectorResourceOperation | null {
  return operations.find(predicate) ?? null
}

function inferOperationPath(
  resource: UconnectorResource | null,
  role: 'list' | 'create' | 'update' | 'comment' | 'delete'
): string {
  const operations = resource?.operations_json ?? []
  if (role === 'list') {
    return (
      findOperation(operations, (item) => item.method === 'GET' && !item.path.includes('{'))
        ?.path ?? ''
    )
  }
  if (role === 'create') {
    return findOperation(operations, (item) => item.method === 'POST')?.path ?? ''
  }
  if (role === 'update') {
    return (
      findOperation(
        operations,
        (item) => ['PATCH', 'PUT'].includes(item.method) && item.path.includes('{')
      )?.path ?? ''
    )
  }
  if (role === 'delete') {
    return (
      findOperation(
        operations,
        (item) =>
          item.method === 'DELETE' &&
          (item.path.match(/\{[^}]+\}|(^|\/):[A-Za-z0-9_]+(?=\/|\?|$)/g)?.length ?? 0) === 1
      )?.path ?? ''
    )
  }
  return (
    findOperation(operations, (item) => {
      const haystack = `${item.path} ${item.operation_id ?? ''} ${item.summary ?? ''}`.toLowerCase()
      return item.method === 'POST' && /(comment|note|activity|remark)/.test(haystack)
    })?.path ?? ''
  )
}

function defaultActivationForm(
  connection: UconnectorConnection | null,
  resource: UconnectorResource | null
): ActivationFormState {
  const objectKey = resource?.resource_key || 'resource'
  return {
    external_id_path: 'id',
    display_path: 'name',
    object_type: connection ? `uconnector.${connection.id.slice(0, 8)}.${objectKey}` : '',
    list_method: 'GET',
    list_path: inferOperationPath(resource, 'list'),
    list_response_root_path: '',
    create_method: 'POST',
    create_path: inferOperationPath(resource, 'create'),
    update_method: 'PATCH',
    update_path: inferOperationPath(resource, 'update'),
    comment_method: 'POST',
    comment_path: inferOperationPath(resource, 'comment'),
    delete_method: 'DELETE',
    delete_path: inferOperationPath(resource, 'delete'),
    date_start_param: '',
    date_end_param: '',
    page_param: '',
    page_size_param: '',
    page_size: '50',
    response_root_path: '',
    max_pages: '1',
    sync_config_json: '',
    field_maps_json: '',
  }
}

function activationToForm(
  connection: UconnectorConnection | null,
  resource: UconnectorResource | null,
  bundle: UconnectorActivationBundle | null
): ActivationFormState {
  const base = defaultActivationForm(connection, resource)
  if (!bundle) return base
  const byRole = new Map(
    bundle.operation_bindings.map((binding) => [binding.operation_role, binding])
  )
  const profile = bundle.sync_profile
  const fieldMaps = bundle.field_maps.map((field) => ({
    field_key: field.field_key,
    external_path: field.external_path,
    display_name: field.display_name,
    value_type: field.value_type,
    direction: field.direction,
    required_for_write: field.required_for_write,
  }))
  return {
    ...base,
    external_id_path: bundle.activation.external_id_path,
    display_path: bundle.activation.display_path || '',
    object_type: bundle.activation.object_type,
    list_method: byRole.get('list')?.method ?? base.list_method,
    list_path: byRole.get('list')?.path_template ?? base.list_path,
    list_response_root_path: byRole.get('list')?.response_root_path ?? '',
    create_method: byRole.get('create')?.method ?? base.create_method,
    create_path: byRole.get('create')?.path_template ?? base.create_path,
    update_method: byRole.get('update')?.method ?? base.update_method,
    update_path: byRole.get('update')?.path_template ?? base.update_path,
    comment_method: byRole.get('comment')?.method ?? base.comment_method,
    comment_path: byRole.get('comment')?.path_template ?? base.comment_path,
    delete_method: byRole.get('delete')?.method ?? base.delete_method,
    delete_path: byRole.get('delete')?.path_template ?? base.delete_path,
    date_start_param: profile?.date_start_param ?? '',
    date_end_param: profile?.date_end_param ?? '',
    page_param: profile?.page_param ?? '',
    page_size_param: profile?.page_size_param ?? '',
    page_size: String(profile?.page_size ?? 50),
    response_root_path: profile?.response_root_path ?? '',
    max_pages: String(profile?.max_pages ?? 1),
    sync_config_json: profile?.config_json ? JSON.stringify(profile.config_json, null, 2) : '',
    field_maps_json: JSON.stringify(fieldMaps, null, 2),
  }
}

function parseJsonObject(value: string, t: ConnectorTranslator): Record<string, any> {
  const parsed = JSON.parse(value)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(t('page.payloadNotObject'))
  }
  return parsed
}

function parseOptionalJsonObject(
  value: string,
  t: ConnectorTranslator
): Record<string, any> | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  return parseJsonObject(trimmed, t)
}

function parseFieldMaps(value: string, t: ConnectorTranslator) {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = JSON.parse(trimmed)
  if (!Array.isArray(parsed)) {
    throw new Error(t('page.fieldMapsNotArray'))
  }
  return parsed.map((field) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) {
      throw new Error(t('page.fieldMapNotObject'))
    }
    return field
  })
}

function maybeOperation(method: UconnectorHttpMethod, path: string, responseRootPath?: string) {
  const trimmed = path.trim()
  if (!trimmed) return null
  return {
    method,
    path_template: trimmed,
    response_root_path: cleanNullable(responseRootPath ?? ''),
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function recordValue(value: unknown): Record<string, any> {
  return isRecord(value) ? value : {}
}

function arrayValue(value: unknown): any[] {
  return Array.isArray(value) ? value : []
}

function textValue(value: unknown, fallback = '-'): string {
  if (value === null || value === undefined || value === '') return fallback
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return JSON.stringify(value) ?? fallback
}

function shortJson(value: unknown): string {
  if (value === null || value === undefined || value === '') return '-'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  const serialized = JSON.stringify(value) ?? '-'
  return serialized.length > 140 ? `${serialized.slice(0, 140)}...` : serialized
}

function setupOperationRows(resource: Record<string, any>) {
  const activation = recordValue(resource.activation)
  const operations = recordValue(activation.operations)
  return Object.entries(operations)
    .map(([role, operation]) => {
      const row = recordValue(operation)
      if (Object.keys(row).length === 0) return null
      return {
        role,
        method: textValue(row.method),
        path: textValue(row.path_template ?? row.path),
        responseRoot: textValue(row.response_root_path, ''),
      }
    })
    .filter(
      (
        row
      ): row is {
        role: string
        method: string
        path: string
        responseRoot: string
      } => row !== null
    )
}

function setupFieldMapRows(resource: Record<string, any>) {
  const activation = recordValue(resource.activation)
  return arrayValue(activation.field_maps).map((field) => recordValue(field))
}

function setupSyncProfileRows(resource: Record<string, any>) {
  const activation = recordValue(resource.activation)
  const profile = recordValue(activation.sync_profile)
  return [
    ['date start', profile.date_start_param],
    ['date end', profile.date_end_param],
    ['page', profile.page_param],
    ['page size param', profile.page_size_param],
    ['page size', profile.page_size],
    ['response root', profile.response_root_path],
    ['max pages', profile.max_pages],
  ].filter(([, value]) => value !== undefined && value !== null && value !== '')
}

function setupRiskRows(resource: Record<string, any>) {
  const risk = recordValue(resource.risk)
  const validation = recordValue(resource.validation)
  return [
    ...Object.entries(risk).map(([key, value]) => [`risk.${key}`, value] as const),
    ...Object.entries(validation).map(([key, value]) => [`validation.${key}`, value] as const),
  ]
}

function recipeResourceRows(recipe: unknown) {
  return arrayValue(recordValue(recipe).resources)
    .map((resource) => {
      const row = recordValue(resource)
      const key = textValue(row.resource_key, '')
      if (!key) return null
      return {
        key,
        displayName: textValue(row.display_name, key),
        operationCount: Object.keys(recordValue(recordValue(row.activation).operations)).length,
        fieldMapCount: arrayValue(recordValue(row.activation).field_maps).length,
      }
    })
    .filter(
      (
        row
      ): row is {
        key: string
        displayName: string
        operationCount: number
        fieldMapCount: number
      } => row !== null
    )
}

function writeProposalPayload(proposal: UconnectorWritePayloadProposal | null) {
  if (!proposal) return null
  if (isRecord(proposal.proposed_payload_json)) return proposal.proposed_payload_json
  if (isRecord(proposal.payload_json)) return proposal.payload_json
  if (isRecord(proposal.proposed_payload)) return proposal.proposed_payload
  return null
}

function writeProposalMissingFields(proposal: UconnectorWritePayloadProposal | null) {
  if (!proposal) return []
  return arrayValue(proposal.missing_fields ?? proposal.missing_required_fields)
}

function writeProposalRisk(proposal: UconnectorWritePayloadProposal | null) {
  if (!proposal) return null
  return proposal.risk_json ?? proposal.risk ?? proposal.risks ?? null
}

export function UniversalConnectorSettingsPage() {
  const t = useTranslations('settings.universalConnector')
  const locale = useLocale()
  const showConnectionUndo = useConnectionTrash(async () => {
    await loadConnections(null)
  })

  const { hats, refetchHats } = useHats()
  const { toast } = useToast()
  const bundleImportInputRef = useRef<HTMLInputElement>(null)
  const mcpEffectsPanelRef = useRef<HTMLElement>(null)
  const [connections, setConnections] = useState<UconnectorConnection[]>([])
  const [mcpSetupAvailable, setMcpSetupAvailable] = useState(false)
  const [resources, setResources] = useState<UconnectorResource[]>([])
  const [activation, setActivation] = useState<UconnectorActivationBundle | null>(null)
  const [records, setRecords] = useState<UconnectorRecord[]>([])
  const [writeRequests, setWriteRequests] = useState<UconnectorWriteRequest[]>([])
  const [syncEstimate, setSyncEstimate] = useState<UconnectorSyncEstimate | null>(null)
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null)
  const [selectedResourceKey, setSelectedResourceKey] = useState<string | null>(null)
  const [preview, setPreview] = useState<Record<string, any> | null>(null)
  const [selectedRecordDetail, setSelectedRecordDetail] = useState<UconnectorRecordDetail | null>(
    null
  )
  const [writePreview, setWritePreview] = useState<Record<string, any> | null>(null)
  const [setupRuns, setSetupRuns] = useState<UconnectorSetupRun[]>([])
  const [activeSetupRun, setActiveSetupRun] = useState<UconnectorSetupRun | null>(null)
  const [selectedSetupResourceKeys, setSelectedSetupResourceKeys] = useState<string[]>([])
  const [setupExportText, setSetupExportText] = useState('')
  const [recipeImportForm, setRecipeImportForm] =
    useState<RecipeImportFormState>(emptyRecipeImportForm)
  const [recipeImportResult, setRecipeImportResult] = useState<UconnectorRecipeImportResult | null>(
    null
  )
  const [selectedRecipeImportResourceKeys, setSelectedRecipeImportResourceKeys] = useState<
    string[] | null
  >(null)
  const [form, setForm] = useState<FormState>(emptyForm)
  const [activationForm, setActivationForm] = useState<ActivationFormState>(
    defaultActivationForm(null, null)
  )
  const [writeForm, setWriteForm] = useState<WriteFormState>(emptyWriteForm)
  const [writeIntent, setWriteIntent] = useState('')
  const [writeProposal, setWriteProposal] = useState<UconnectorWritePayloadProposal | null>(null)
  const [setupForm, setSetupForm] = useState<SetupFormState>(emptySetupForm)
  const [setupStaticHeadersDirty, setSetupStaticHeadersDirty] = useState(false)
  const [recordSearch, setRecordSearch] = useState('')
  const [recordFieldKey, setRecordFieldKey] = useState('')
  const [recordFilterOperator, setRecordFilterOperator] =
    useState<UconnectorRecordFieldFilterOperator>('contains')
  const [recordFilterValue, setRecordFilterValue] = useState('')
  const [recordSortField, setRecordSortField] = useState('')
  const [recordSortDirection, setRecordSortDirection] = useState<'asc' | 'desc'>('desc')
  const [syncWindowStart, setSyncWindowStart] = useState('')
  const [syncWindowEnd, setSyncWindowEnd] = useState('')
  const [hatFilter, setHatFilter] = useState('')
  const [isLoading, setIsLoading] = useState(true)
  const [isSaving, setIsSaving] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)

  const selectedConnection = useMemo(
    () => connections.find((connection) => connection.id === selectedConnectionId) || null,
    [connections, selectedConnectionId]
  )
  const selectedConnectionHealth = selectedConnection
    ? getUconnectorConnectionHealthView(selectedConnection, t)
    : null
  const credentialInputCopy = getUconnectorCredentialInputCopy(selectedConnection, t)
  const guidedTargetForm = useMemo(
    () => setupTargetForm(form, selectedConnection),
    [form, selectedConnection]
  )
  const guidedSetupPlan = useMemo(
    () => setupAssistantPlan(guidedTargetForm, setupForm),
    [guidedTargetForm, setupForm]
  )
  const connectionFormDirty = hasConnectionChanges(form, selectedConnection)
  const canUseStoredSetupCredential = Boolean(
    selectedConnection?.credential_present &&
    reusableSetupConnectionId(selectedConnection, guidedSetupPlan, setupForm)
  )
  const setupDisabled =
    busyAction !== null ||
    isSaving ||
    !guidedSetupPlan.baseUrl ||
    (form.auth_mode !== 'none' && !form.api_key.trim() && !canUseStoredSetupCredential)
  const selectedResource = useMemo(
    () => resources.find((resource) => resource.resource_key === selectedResourceKey) || null,
    [resources, selectedResourceKey]
  )
  const mcpConnection = selectedConnection?.mcp_url ? selectedConnection : null
  const operationRows = (
    mcpConnection
      ? resources.filter(
          (resource) =>
            resource.source_type === 'mcp' &&
            resource.connection_id === mcpConnection.id &&
            resource.discovery_current !== false
        )
      : selectedResource
        ? [selectedResource]
        : []
  ).flatMap((resource) => resource.operations_json.map((operation) => ({ resource, operation })))
  const setupProposal = activeSetupRun?.proposal_json ?? null
  const setupProposalResources = Array.isArray(setupProposal?.resources)
    ? (setupProposal.resources as Array<Record<string, any>>)
    : []
  const recipeImportResources = useMemo(() => {
    try {
      return recipeResourceRows(JSON.parse(recipeImportForm.recipe_json))
    } catch {
      return []
    }
  }, [recipeImportForm.recipe_json])
  const recipeImportResourceKeys = useMemo(
    () => recipeImportResources.map((resource) => resource.key),
    [recipeImportResources]
  )
  const selectedRecipeImportResourceKeySet = useMemo(
    () => new Set(selectedRecipeImportResourceKeys ?? recipeImportResourceKeys),
    [recipeImportResourceKeys, selectedRecipeImportResourceKeys]
  )
  const selectedRecipeImportResourceCount = selectedRecipeImportResourceKeySet.size
  const canApplyRecipeImport =
    Boolean(recipeImportForm.recipe_json.trim()) &&
    recipeImportForm.use_connection_form &&
    Boolean(form.base_url.trim()) &&
    Boolean(form.api_key.trim()) &&
    selectedRecipeImportResourceCount > 0
  const recipeImportPreview = recordValue(recipeImportResult?.preview)
  const recipeImportValidation = recordValue(recipeImportResult?.validation)
  const setupUnsupportedOperations = Array.isArray(setupProposal?.unsupported_operations)
    ? (setupProposal.unsupported_operations as Array<Record<string, any>>)
    : []
  const setupTraceSummary = Array.isArray(setupProposal?.trace_summary)
    ? (setupProposal.trace_summary as Array<Record<string, any>>)
    : []
  const proposedWritePayload = writeProposalPayload(writeProposal)
  const proposedWriteMissingFields = writeProposalMissingFields(writeProposal)
  const proposedWriteRisk = writeProposalRisk(writeProposal)

  const filteredHats = useMemo(() => {
    const query = hatFilter.trim().toLowerCase()
    if (!query) return hats
    return hats.filter((hat) => hat.name.toLowerCase().includes(query))
  }, [hatFilter, hats])

  async function loadConnections(nextSelectedId?: string | null) {
    setIsLoading(true)
    try {
      const rows = await listUconnectorConnections(setMcpSetupAvailable)
      setConnections(rows)
      const requestedAccount = new URLSearchParams(window.location.search).get('account')
      const requested = requestedAccount
        ? rows.find((row) => row.canonical_account_id === requestedAccount)
        : null
      const selectedId =
        nextSelectedId ??
        selectedConnectionId ??
        requested?.id ??
        (requestedAccount ? null : (rows[0]?.id ?? null))
      if (requestedAccount && !requested && !nextSelectedId) {
        toast({
          title: t('page.connectionUnavailable'),
          description: t('page.accountNotAvailable'),
          variant: 'destructive',
        })
      }
      setSelectedConnectionId(selectedId)
      const selected = rows.find((row) => row.id === selectedId)
      setForm(selected ? connectionToForm(selected) : emptyForm)
    } catch (error) {
      toast({
        title: t('page.uconnectorUnavailable'),
        description: error instanceof Error ? error.message : t('page.loadConnectionsFailed'),
        variant: 'destructive',
      })
    } finally {
      setIsLoading(false)
    }
  }

  async function handleExportBundle() {
    setBusyAction('bundle-export')
    try {
      const bundle = await exportUconnectorBundle()
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `sara-uconnector-bundle-${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(anchor)
      anchor.click()
      document.body.removeChild(anchor)
      URL.revokeObjectURL(url)
      toast({ title: t('page.exported') })
    } catch (error) {
      toast({
        title: t('page.exportFailed'),
        description: error instanceof Error ? error.message : t('page.exportFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleImportBundleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    setBusyAction('bundle-import')
    try {
      const text = await file.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (jsonError) {
        const lines = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
        if (lines.length !== 1) throw jsonError
        parsed = JSON.parse(lines[0])
      }
      const result = await importUconnectorBundle(parsed)
      const firstImportedId = result.imported_connections[0]?.id ?? null
      await loadConnections(firstImportedId)
      toast({
        title: t('page.imported'),
        description: t('page.importedDetail', { count: result.imported_connections.length }),
      })
    } catch (error) {
      toast({
        title: t('page.importFailed'),
        description: error instanceof Error ? error.message : t('page.importFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function loadResources(connectionId: string | null) {
    setResources([])
    setActivation(null)
    setRecords([])
    setWriteRequests([])
    setSyncEstimate(null)
    setPreview(null)
    setSelectedRecordDetail(null)
    setWritePreview(null)
    setSetupRuns([])
    setActiveSetupRun(null)
    setSelectedSetupResourceKeys([])
    setSetupExportText('')
    setRecipeImportResult(null)
    setSelectedRecipeImportResourceKeys(null)
    setSelectedResourceKey(null)
    if (!connectionId) return

    try {
      const [rows, runs] = await Promise.all([
        listUconnectorResources(connectionId, { include_superseded: true }),
        listUconnectorSetupRuns(connectionId),
      ])
      setResources(rows)
      setSelectedResourceKey(
        rows.find((row) => row.discovery_current !== false)?.resource_key ?? null
      )
      setSetupRuns(runs)
      setActiveSetupRun(runs[0] ?? null)
      const proposalResources = Array.isArray(runs[0]?.proposal_json?.resources)
        ? (runs[0]?.proposal_json?.resources as Array<Record<string, any>>)
        : []
      setSelectedSetupResourceKeys(
        proposalResources.map((resource) => String(resource.resource_key)).filter(Boolean)
      )
    } catch (error) {
      toast({
        title: t('page.resourcesUnavailable'),
        description: error instanceof Error ? error.message : t('page.resourcesFailed'),
        variant: 'destructive',
      })
    }
  }

  async function loadProductionState(connectionId: string | null, resourceKey: string | null) {
    setActivation(null)
    setRecords([])
    setWriteRequests([])
    setSyncEstimate(null)
    setPreview(null)
    setSelectedRecordDetail(null)
    setWritePreview(null)
    setWriteProposal(null)
    if (!connectionId || !resourceKey || mcpConnection) {
      setActivationForm(defaultActivationForm(selectedConnection, selectedResource))
      return
    }

    try {
      const nextActivation = await getUconnectorResourceActivation(connectionId, resourceKey)
      setActivation(nextActivation)
      setActivationForm(activationToForm(selectedConnection, selectedResource, nextActivation))
      if (nextActivation) {
        const [nextRecordResult, nextWriteRequests, nextSyncEstimate] = await Promise.all([
          queryUconnectorRecords(connectionId, resourceKey, buildRecordQuery()),
          listUconnectorWriteRequests(connectionId, resourceKey),
          getUconnectorSyncEstimate(connectionId, resourceKey),
        ])
        setRecords(nextRecordResult.records)
        setWriteRequests(nextWriteRequests)
        setSyncEstimate(nextSyncEstimate)
      }
    } catch (error) {
      toast({
        title: t('page.resourceStateUnavailable'),
        description: error instanceof Error ? error.message : t('page.resourceStateFailed'),
        variant: 'destructive',
      })
    }
  }

  useEffect(() => {
    void refetchHats()
    void loadConnections(null)
  }, [])

  useEffect(() => {
    void loadResources(selectedConnectionId)
  }, [selectedConnectionId])

  useEffect(() => {
    void loadProductionState(selectedConnectionId, selectedResourceKey)
  }, [selectedConnectionId, selectedResourceKey, mcpConnection?.id])

  function toggleHat(hatId: string) {
    setForm((current) => {
      const selected = new Set(current.hat_ids)
      if (selected.has(hatId)) selected.delete(hatId)
      else selected.add(hatId)
      return { ...current, hat_ids: Array.from(selected) }
    })
  }

  function changeAuthMode(value: string) {
    setForm((current) => ({
      ...current,
      auth_mode: value as UconnectorAuthMode,
      api_key: value === 'none' ? '' : current.api_key,
      auth_value_template: value === 'none' ? '' : current.auth_value_template,
    }))
  }

  async function handleSave() {
    setIsSaving(true)
    try {
      const payload = connectionPayload(form)
      const saved = selectedConnection
        ? await updateUconnectorConnection(selectedConnection.id, payload)
        : await createUconnectorConnection(payload)
      toast({ title: t('page.connectionSaved') })
      await loadConnections(saved.id)
      setForm((current) => ({ ...current, api_key: '' }))
      setRecipeImportForm((current) => ({ ...current, use_connection_form: true }))
    } catch (error) {
      toast({
        title: t('page.saveFailed'),
        description: error instanceof Error ? error.message : t('page.saveFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setIsSaving(false)
    }
  }

  async function handleWriteAccessChange(enabled: boolean) {
    if (!selectedConnection) return
    setBusyAction('write-access')
    try {
      const updated = await updateUconnectorConnection(selectedConnection.id, {
        writes_enabled: enabled,
        expected_write_authorization_revision: selectedConnection.write_access.revision,
      })
      await loadConnections(updated.id)
      toast({
        title: enabled ? t('page.writeEnabled') : t('page.writeDisabled'),
        description: enabled ? t('page.writeEnabledDetail') : t('page.writeDisabledDetail'),
      })
    } catch (error) {
      toast({
        title: t('page.writeUnchanged'),
        description: error instanceof Error ? error.message : t('page.writeUpdateFailed'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleReadAccessChange(enabled: boolean) {
    if (!selectedConnection) return
    setBusyAction('read-access')
    try {
      const updated = await updateUconnectorConnection(selectedConnection.id, {
        reads_enabled: enabled,
        expected_read_authorization_revision: selectedConnection.read_access.revision,
      })
      await loadConnections(updated.id)
      toast({
        title: t(enabled ? 'toast.readEnabled' : 'toast.readDisabled'),
        description: t(enabled ? 'access.readEnabledReason' : 'access.readDisabledReason'),
      })
    } catch (error) {
      toast({
        title: t('toast.readUnchanged'),
        description: error instanceof Error ? error.message : t('toast.readUpdateFailed'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  function replaceResource(updated: UconnectorResource) {
    setResources((current) =>
      current.map((resource) => (resource.id === updated.id ? updated : resource))
    )
  }

  async function handleAssessOperationEffects() {
    if (!selectedConnection || !selectedResource) return
    setBusyAction('operation-effects-assess')
    try {
      const result = await assessUconnectorOperationEffects(
        selectedConnection.id,
        selectedResource.resource_key
      )
      replaceResource(result.resource)
      toast({
        title: t('toast.effectsAssessed'),
        description: t('toast.effectsAssessedCount', {
          assessed: result.assessed_operation_count,
          total: result.resource.operations_json.length,
        }),
      })
    } catch (error) {
      toast({
        title: t('toast.effectsUnavailable'),
        description: error instanceof Error ? error.message : t('toast.effectsAssessFailed'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleOperationAuthorizationChange(
    resource: UconnectorResource,
    operation: UconnectorResourceOperation,
    enabled: boolean
  ) {
    if (!selectedConnection || !operation.effect_assessment) return
    setBusyAction(`operation-effect-${operation.effect_assessment.id}`)
    try {
      const result = await setUconnectorOperationEffectAuthorization(
        selectedConnection.id,
        resource.resource_key,
        {
          method: operation.method as UconnectorHttpMethod | 'MCP',
          path: operation.path,
          assessment_id: operation.effect_assessment.id,
          expected_revision: operation.effect_assessment.authorization.revision,
          enabled,
        }
      )
      replaceResource(result.resource)
      toast({
        title: t(enabled ? 'toast.operationAllowed' : 'toast.operationOff'),
        description: `${operation.method.toUpperCase()} ${operation.path}`,
      })
    } catch (error) {
      toast({
        title: t('toast.operationUnchanged'),
        description: error instanceof Error ? error.message : t('toast.operationUpdateFailed'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleRunSetupAssistant() {
    setBusyAction('setup-run')
    setSetupExportText('')
    let setupSucceeded = false
    const submittedApiKey = form.api_key
    try {
      const staticHeaders = setupStaticHeadersDirty
        ? parseJsonObject(setupForm.static_headers_json, t)
        : undefined
      const targetForm = setupTargetForm(form, selectedConnection)
      const plan = setupAssistantPlan(targetForm, setupForm)
      const connectionId = reusableSetupConnectionId(selectedConnection, plan, setupForm)
      const created = await createUconnectorSetupRun({
        connection_id: connectionId,
        display_name:
          form.display_name ||
          (plan.mcpUrl
            ? maybeParseUrl(plan.mcpUrl)?.host || t('mcp.connectionName')
            : 'API connection'),
        base_url: plan.baseUrl || form.base_url,
        api_key: cleanNullable(targetForm.api_key),
        auth_mode: targetForm.auth_mode,
        auth_header_name: targetForm.auth_mode === 'api_key_header' ? plan.authHeaderName : null,
        auth_query_param_name:
          targetForm.auth_mode === 'api_key_query'
            ? cleanNullable(targetForm.auth_query_param_name)
            : null,
        auth_value_template: cleanNullable(targetForm.auth_value_template),
        target_use_case: cleanNullable(setupForm.target_use_case),
        openapi_url: plan.openapiUrl,
        postman_url: cleanNullable(targetForm.postman_url),
        docs_url: cleanNullable(targetForm.docs_url),
        mcp_url: plan.mcpUrl,
        hat_ids: form.hat_ids,
        static_headers_json: staticHeaders,
      })
      setSelectedConnectionId(created.connection.id)
      await loadConnections(created.connection.id)
      const run = await runUconnectorSetupRun(created.run.id)
      setActiveSetupRun(run)
      const proposalResources = Array.isArray(run.proposal_json?.resources)
        ? (run.proposal_json?.resources as Array<Record<string, any>>)
        : []
      setSelectedSetupResourceKeys(
        proposalResources.map((resource) => String(resource.resource_key)).filter(Boolean)
      )
      const completed = run.status === 'completed' && run.stage === 'proposal_ready'
      const mcpProposalReady = completed && Boolean(created.connection.mcp_url)
      const proposalReady = completed && (mcpProposalReady || proposalResources.length > 0)
      toast({
        title: mcpProposalReady
          ? t('mcp.proposalReady')
          : proposalReady
            ? t('page.setupReady')
            : t('page.setupNeedsAttention'),
        description: mcpProposalReady
          ? t('mcp.reviewOperations')
          : proposalReady
            ? t('page.resourcesForReview', { count: proposalResources.length })
            : t('page.setupNoProposal'),
        ...(proposalReady ? {} : { variant: 'destructive' as const }),
      })
      await loadConnections(created.connection.id)
      await loadResources(created.connection.id)
      if (mcpProposalReady) {
        mcpEffectsPanelRef.current?.focus({ preventScroll: true })
        mcpEffectsPanelRef.current?.scrollIntoView?.({ block: 'nearest' })
      }
      setupSucceeded = proposalReady
    } catch (error) {
      toast({
        title: guidedSetupPlan.mcpUrl ? t('mcp.discoveryFailed') : t('page.setupFailed'),
        description:
          error instanceof Error
            ? error.message
            : guidedSetupPlan.mcpUrl
              ? t('mcp.discoveryFailedDetail')
              : t('page.setupFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
      if (setupSucceeded) {
        setForm((current) => ({ ...current, api_key: '' }))
      } else if (submittedApiKey) {
        setForm((current) => ({ ...current, api_key: current.api_key || submittedApiKey }))
      }
    }
  }

  function toggleSetupResource(resourceKey: string) {
    setSelectedSetupResourceKeys((current) =>
      current.includes(resourceKey)
        ? current.filter((key) => key !== resourceKey)
        : [...current, resourceKey]
    )
  }

  function toggleRecipeImportResource(resourceKey: string) {
    setSelectedRecipeImportResourceKeys((current) => {
      const currentSelection = current ?? recipeImportResourceKeys
      return currentSelection.includes(resourceKey)
        ? currentSelection.filter((key) => key !== resourceKey)
        : [...currentSelection, resourceKey]
    })
  }

  async function handleApplySetupRun() {
    if (!activeSetupRun) return
    setBusyAction('setup-apply')
    try {
      const result = await applyUconnectorSetupRun(activeSetupRun.id, {
        selected_resource_keys: selectedSetupResourceKeys,
      })
      setActiveSetupRun(result.run)
      toast({ title: t('page.appliedResources', { count: result.applied_resources.length }) })
      await loadConnections(result.run.connection_id)
      await loadResources(result.run.connection_id)
    } catch (error) {
      toast({
        title: t('page.applyFailed'),
        description: error instanceof Error ? error.message : t('page.applyFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleExportSetup(kind: 'recipe' | 'trace') {
    if (!activeSetupRun) return
    setBusyAction(`setup-export-${kind}`)
    try {
      if (kind === 'recipe') {
        const recipe = await exportUconnectorSetupRecipe(activeSetupRun.id)
        setSetupExportText(JSON.stringify(recipe, null, 2))
      } else {
        setSetupExportText(await exportUconnectorSetupTraceJsonl(activeSetupRun.id))
      }
    } catch (error) {
      toast({
        title: t('page.exportFailed'),
        description: error instanceof Error ? error.message : t('page.exportSetupFailed'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleImportRecipe(mode: 'preview' | 'apply') {
    setBusyAction(`recipe-import-${mode}`)
    setRecipeImportResult(null)
    try {
      const recipe = parseJsonObject(recipeImportForm.recipe_json, t)
      if (
        mode === 'apply' &&
        (!recipeImportForm.use_connection_form ||
          !cleanNullable(form.base_url) ||
          !cleanNullable(form.api_key))
      ) {
        throw new Error(t('page.recipeNeedsKey'))
      }
      if (mode === 'apply' && selectedRecipeImportResourceCount === 0) {
        throw new Error(t('page.recipeNeedsResource'))
      }
      const result = await importUconnectorSetupRecipe({
        mode,
        recipe_json: recipe,
        apply_resource_keys: selectedRecipeImportResourceKeys,
        connection: recipeImportForm.use_connection_form
          ? {
              display_name: cleanNullable(form.display_name),
              base_url: cleanNullable(form.base_url),
              auth_mode: form.auth_mode,
              auth_header_name:
                form.auth_mode === 'api_key_header' ? cleanNullable(form.auth_header_name) : null,
              auth_query_param_name:
                form.auth_mode === 'api_key_query'
                  ? cleanNullable(form.auth_query_param_name)
                  : null,
              api_key: cleanNullable(form.api_key),
              openapi_url: cleanNullable(form.openapi_url),
              postman_url: cleanNullable(form.postman_url),
              docs_url: cleanNullable(form.docs_url),
              hat_ids: form.hat_ids,
            }
          : null,
      })
      setRecipeImportResult(result)
      if (mode === 'apply') {
        const nextConnectionId = result.connection?.id ?? selectedConnectionId
        if (nextConnectionId) {
          await loadConnections(nextConnectionId)
          await loadResources(nextConnectionId)
        }
        setForm((current) => ({ ...current, api_key: '' }))
      }
      toast({
        title: mode === 'apply' ? t('page.recipeApplied') : t('page.recipePreviewReady'),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Recipe import request failed.'
      setRecipeImportResult({
        status: 'unavailable',
        mode,
        valid: false,
        errors: [message],
      })
      toast({
        title: mode === 'apply' ? t('page.recipeUnavailable') : t('page.recipePreviewUnavailable'),
        description: message,
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function runAction(action: 'test' | 'discover' | 'preview' | 'delete' | 'pause') {
    if (!selectedConnection) return
    setBusyAction(action)
    try {
      const actionConnection =
        (action === 'test' || action === 'discover') && connectionFormDirty
          ? await updateUconnectorConnection(selectedConnection.id, connectionPayload(form))
          : selectedConnection
      if (actionConnection !== selectedConnection) {
        setConnections((current) =>
          current.map((connection) =>
            connection.id === actionConnection.id ? actionConnection : connection
          )
        )
        setForm(connectionToForm(actionConnection))
      }
      if (action === 'test') {
        const result = await testUconnectorConnection(actionConnection.id)
        if (result.ok) {
          toast({ title: t('page.accessVerified') })
        } else {
          const failedView = getUconnectorConnectionHealthView(
            {
              ...actionConnection,
              overall_status: result.overall_status,
            },
            t
          )
          toast({
            title: failedView.label,
            description: failedView.action ?? failedView.summary,
            variant: 'destructive',
          })
        }
      }
      if (action === 'discover') {
        const result = await discoverUconnectorConnection(actionConnection.id)
        const complete = result.status === 'completed' && Number(result.resource_count) > 0
        toast({
          title: complete ? t('page.discoveryCompleted') : t('page.discoveryNeedsAttention'),
          description: complete
            ? t('page.discoveredCount', { count: result.resource_count })
            : t('page.discoveryNone'),
          ...(complete ? {} : { variant: 'destructive' as const }),
        })
      }
      if (action === 'preview' && selectedResourceKey) {
        setPreview(await previewUconnectorResource(selectedConnection.id, selectedResourceKey))
        return
      }
      if (action === 'pause') {
        await updateUconnectorConnection(selectedConnection.id, {
          status: selectedConnection.status === 'paused' ? 'draft' : 'paused',
        })
      }
      if (action === 'delete') {
        const deletion = await deleteUconnectorConnection(selectedConnection.id)
        showConnectionUndo(deletion)
        await loadConnections(null)
        return
      }
      await loadConnections(selectedConnection.id)
      await loadResources(selectedConnection.id)
    } catch (error) {
      toast({
        title: t('page.actionFailed'),
        description: error instanceof Error ? error.message : t('page.actionFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleActivateResource() {
    if (!selectedConnection || !selectedResourceKey) return
    setBusyAction('activate')
    try {
      const nextActivation = await activateUconnectorResource(
        selectedConnection.id,
        selectedResourceKey,
        {
          external_id_path: activationForm.external_id_path,
          display_path: cleanNullable(activationForm.display_path),
          object_type: cleanNullable(activationForm.object_type),
          operations: {
            list: maybeOperation(
              activationForm.list_method,
              activationForm.list_path,
              activationForm.list_response_root_path
            ),
            create: maybeOperation(activationForm.create_method, activationForm.create_path),
            update: maybeOperation(activationForm.update_method, activationForm.update_path),
            comment: maybeOperation(activationForm.comment_method, activationForm.comment_path),
            delete: maybeOperation(activationForm.delete_method, activationForm.delete_path),
          },
          field_maps: parseFieldMaps(activationForm.field_maps_json, t),
          sync_profile: {
            date_start_param: cleanNullable(activationForm.date_start_param),
            date_end_param: cleanNullable(activationForm.date_end_param),
            page_param: cleanNullable(activationForm.page_param),
            page_size_param: cleanNullable(activationForm.page_size_param),
            page_size: Number.parseInt(activationForm.page_size, 10) || 50,
            response_root_path: cleanNullable(activationForm.response_root_path),
            max_pages: Number.parseInt(activationForm.max_pages, 10) || 1,
            config_json: parseOptionalJsonObject(activationForm.sync_config_json, t),
          },
        }
      )
      setActivation(nextActivation)
      toast({ title: t('page.resourceActivated') })
      await loadProductionState(selectedConnection.id, selectedResourceKey)
    } catch (error) {
      toast({
        title: t('page.activationFailed'),
        description: error instanceof Error ? error.message : t('page.activationFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleSyncResource(resume?: UconnectorSyncRun) {
    if (!selectedConnection || !selectedResourceKey) return
    setBusyAction('sync')
    try {
      const result = await syncUconnectorResource(selectedConnection.id, selectedResourceKey, {
        resume_run_id: resume?.id,
        window_start: resume ? resume.requested_window_start : cleanNullable(syncWindowStart),
        window_end: resume ? resume.requested_window_end : cleanNullable(syncWindowEnd),
        max_pages: Number.parseInt(activationForm.max_pages, 10) || 1,
        page_size: resume
          ? resume.result_json.page_size
          : Number.parseInt(activationForm.page_size, 10) || 50,
      })
      const complete = result.run.result_json.coverage_mode === 'complete'
      toast({
        title: complete
          ? t('page.syncedRecords', { count: result.run.record_count })
          : t('page.syncPartial'),
        description: complete
          ? undefined
          : result.run.result_json.resumable
            ? t('page.syncContinue', { count: result.run.record_count })
            : t('page.syncPartialDetail'),
      })
      await loadProductionState(selectedConnection.id, selectedResourceKey)
    } catch (error) {
      await loadProductionState(selectedConnection.id, selectedResourceKey)
      toast({
        title: t('page.syncFailed'),
        description: error instanceof Error ? error.message : t('page.syncFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleCancelSync(run: UconnectorSyncRun) {
    try {
      await cancelUconnectorSyncRun(run.id)
      toast({
        title: t('page.syncCancelled'),
        description: t('page.syncCancelledDetail'),
      })
      if (selectedConnection && selectedResourceKey) {
        setSyncEstimate(await getUconnectorSyncEstimate(selectedConnection.id, selectedResourceKey))
      }
    } catch (error) {
      toast({
        title: t('page.syncCancelFailed'),
        description: error instanceof Error ? error.message : t('page.syncCancelFailedDetail'),
        variant: 'destructive',
      })
    }
  }

  async function handleEstimateSync() {
    if (!selectedConnection || !selectedResourceKey) return
    const syncIsRunning = busyAction === 'sync'
    if (!syncIsRunning) setBusyAction('sync-estimate')
    try {
      const estimate = await getUconnectorSyncEstimate(selectedConnection.id, selectedResourceKey)
      setSyncEstimate(estimate)
      toast({ title: t('page.cachedRecordsTitle', { count: estimate.cached_record_count }) })
    } catch (error) {
      toast({
        title: t('page.estimateFailed'),
        description: error instanceof Error ? error.message : t('page.estimateFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      if (!syncIsRunning) setBusyAction(null)
    }
  }

  async function refreshRecords() {
    if (!selectedConnection || !selectedResourceKey || !activation) return
    setSelectedRecordDetail(null)
    const result = await queryUconnectorRecords(
      selectedConnection.id,
      selectedResourceKey,
      buildRecordQuery()
    )
    setRecords(result.records)
  }

  function buildRecordQuery() {
    const filterField = recordFieldKey.trim()
    const sortField = recordSortField.trim()
    return {
      search: cleanNullable(recordSearch),
      filters: filterField
        ? [
            {
              field_key: filterField,
              operator: recordFilterOperator,
              value: ['is_empty', 'not_empty'].includes(recordFilterOperator)
                ? null
                : cleanNullable(recordFilterValue),
            },
          ]
        : [],
      sort: sortField
        ? {
            field_key: sortField,
            direction: recordSortDirection,
          }
        : null,
      limit: 100,
      offset: 0,
    }
  }

  async function handleSelectRecord(record: UconnectorRecord) {
    setWriteForm({
      ...writeForm,
      record_id: record.id,
      target_external_id: record.external_id,
    })
    setSelectedRecordDetail(null)
    try {
      setSelectedRecordDetail(await getUconnectorRecord(record.id))
    } catch (error) {
      toast({
        title: t('page.recordUnavailable'),
        description: error instanceof Error ? error.message : t('page.recordFailed'),
        variant: 'destructive',
      })
    }
  }

  async function handlePreviewWriteRequest() {
    if (!selectedConnection || !selectedResourceKey) return
    setBusyAction('write-preview')
    try {
      const selectedRecord = records.find((record) => record.id === writeForm.record_id)
      setWritePreview(
        await previewUconnectorWriteRequest(
          selectedConnection.id,
          selectedResourceKey,
          writeForm.operation_role,
          {
            record_id: writeForm.record_id || null,
            target_external_id:
              cleanNullable(writeForm.target_external_id) ?? selectedRecord?.external_id ?? null,
            payload_json: parseJsonObject(writeForm.payload_json, t),
          }
        )
      )
      toast({ title: t('page.writeValidated') })
    } catch (error) {
      toast({
        title: t('page.writePreviewFailed'),
        description: error instanceof Error ? error.message : t('page.writePreviewFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleProposeWritePayload() {
    if (!selectedConnection || !selectedResourceKey) return
    setBusyAction('write-propose')
    setWriteProposal(null)
    try {
      const selectedRecord = records.find((record) => record.id === writeForm.record_id)
      let currentPayload: Record<string, any> | null = null
      try {
        currentPayload = parseOptionalJsonObject(writeForm.payload_json, t)
      } catch {
        currentPayload = null
      }
      const proposal = await proposeUconnectorWritePayload(
        selectedConnection.id,
        selectedResourceKey,
        {
          operation_role: writeForm.operation_role,
          intent: writeIntent.trim(),
          record_id: writeForm.record_id || null,
          target_external_id:
            cleanNullable(writeForm.target_external_id) ?? selectedRecord?.external_id ?? null,
          known_fields: currentPayload,
        }
      )
      setWriteProposal(proposal)
      const proposedPayload = writeProposalPayload(proposal)
      if (proposedPayload) {
        setWriteForm((current) => ({
          ...current,
          payload_json: JSON.stringify(proposedPayload, null, 2),
        }))
      }
      toast({ title: t('page.writeProposalReady') })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not propose write payload.'
      setWriteProposal({
        status: 'unavailable',
        missing_fields: [],
        risk: { unavailable: message },
      })
      toast({
        title: t('page.writeProposalUnavailable'),
        description: message,
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  function handleUseWriteProposalPayload() {
    const proposedPayload = writeProposalPayload(writeProposal)
    if (!proposedPayload) return
    setWriteForm((current) => ({
      ...current,
      payload_json: JSON.stringify(proposedPayload, null, 2),
    }))
  }

  async function handleCreateWriteRequest() {
    if (!selectedConnection || !selectedResourceKey) return
    setBusyAction('write-create')
    try {
      const selectedRecord = records.find((record) => record.id === writeForm.record_id)
      await createUconnectorWriteRequest(selectedConnection.id, selectedResourceKey, {
        operation_role: writeForm.operation_role,
        record_id: writeForm.record_id || null,
        target_external_id:
          cleanNullable(writeForm.target_external_id) ?? selectedRecord?.external_id ?? null,
        payload_json: parseJsonObject(writeForm.payload_json, t),
      })
      toast({ title: t('page.writePreviewCreated') })
      setWritePreview(null)
      setWriteRequests(
        await listUconnectorWriteRequests(selectedConnection.id, selectedResourceKey)
      )
    } catch (error) {
      toast({
        title: t('page.writeDraftFailed'),
        description: error instanceof Error ? error.message : t('page.writeDraftFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleCancelWriteRequest(id: string) {
    if (!selectedConnection || !selectedResourceKey) return
    setBusyAction(`cancel-${id}`)
    try {
      await cancelUconnectorWriteRequest(id)
      toast({ title: t('page.writeCancelled') })
      setWriteRequests(
        await listUconnectorWriteRequests(selectedConnection.id, selectedResourceKey)
      )
      await refreshRecords()
    } catch (error) {
      toast({
        title: t('page.writeActionFailed'),
        description: error instanceof Error ? error.message : t('page.writeActionFailedDetail'),
        variant: 'destructive',
      })
    } finally {
      setBusyAction(null)
    }
  }

  function startNewConnection() {
    setSelectedConnectionId(null)
    setResources([])
    setActivation(null)
    setRecords([])
    setWriteRequests([])
    setPreview(null)
    setSelectedRecordDetail(null)
    setWritePreview(null)
    setSelectedResourceKey(null)
    setSetupRuns([])
    setActiveSetupRun(null)
    setSelectedSetupResourceKeys([])
    setSetupExportText('')
    setRecipeImportResult(null)
    setSelectedRecipeImportResourceKeys(null)
    setForm(emptyForm)
    setSetupForm(emptySetupForm)
    setSetupStaticHeadersDirty(false)
    setRecipeImportForm(emptyRecipeImportForm)
    setWriteIntent('')
    setWriteProposal(null)
  }

  return (
    <div className={styles.page} data-testid="uconnector-page">
      <input
        ref={bundleImportInputRef}
        type="file"
        accept=".json,.jsonl,application/json,application/x-ndjson"
        hidden
        onChange={handleImportBundleFile}
      />
      <PageHeader
        title={t('page.title')}
        description={t('page.description')}
        actions={
          <>
            <Button
              variant="neutral"
              onClick={handleExportBundle}
              disabled={busyAction !== null}
              data-testid="uconnector-export-bundle"
              size="sm"
              loading={busyAction === 'bundle-export'}
              leadingIcon="action.download"
            >
              {t('page.exportConnections')}
            </Button>
            <Button
              variant="neutral"
              onClick={() => bundleImportInputRef.current?.click()}
              disabled={busyAction !== null}
              data-testid="uconnector-import-bundle"
              size="sm"
              loading={busyAction === 'bundle-import'}
              leadingIcon="action.upload"
            >
              {t('page.import')}
            </Button>
            <Button
              onClick={startNewConnection}
              disabled={busyAction !== null || isSaving}
              data-testid="uconnector-new-connection"
              size="sm"
              leadingIcon="action.create"
            >
              {t('page.newConnection')}
            </Button>
          </>
        }
      />

      <Suspense fallback={null}>
        <IntegrationCallbackBanner />
      </Suspense>
      <ConnectionDeleteDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        onConfirm={() => {
          void runAction('delete')
        }}
      />
      <ConnectorCatalog allowPublishing />
      <PanelCard
        id="connection-editor"
        className={styles.anchor}
        flush
        size="lg"
        icon="entity.aiModel"
        title={t('page.guidedSetup')}
        description={
          selectedConnection
            ? t('page.editing', { name: selectedConnection.display_name })
            : t('page.guidedNew')
        }
        actions={
          activeSetupRun && !mcpConnection ? (
            <Badge size="xs" tone={runTone(activeSetupRun.status)}>
              {activeSetupRun.status}
            </Badge>
          ) : null
        }
      >
        <div className={styles.fieldsTwo}>
          <Field label={t('page.systemName')}>
            <Input
              id="uconnector-guided-name"
              data-testid="uconnector-guided-name"
              name="connector-guided-display-label"
              autoComplete="off"
              value={form.display_name}
              placeholder={t('page.systemNamePlaceholder')}
              onChange={(event) => setForm({ ...form, display_name: event.target.value })}
            />
          </Field>
          <Field label={t('page.appUrl')}>
            <Input
              id="uconnector-guided-base-url"
              data-testid="uconnector-guided-base-url"
              value={form.base_url}
              placeholder="https://erp.example.com/htdocs"
              onChange={(event) => setForm({ ...form, base_url: event.target.value })}
            />
          </Field>
          {mcpSetupAvailable ? (
            <Field label={t('mcp.endpoint')}>
              <Input
                id="uconnector-guided-mcp-url"
                data-testid="uconnector-guided-mcp-url"
                type="url"
                value={form.mcp_url}
                onChange={(event) => {
                  const mcpUrl = event.target.value
                  setForm((current) => ({
                    ...current,
                    mcp_url: mcpUrl,
                    auth_mode:
                      mcpUrl.trim() &&
                      !current.mcp_url.trim() &&
                      !selectedConnection &&
                      !current.api_key.trim() &&
                      current.auth_mode === emptyForm.auth_mode
                        ? 'none'
                        : current.auth_mode,
                  }))
                }}
              />
            </Field>
          ) : null}
          {guidedSetupPlan.mcpUrl ? (
            <div className={styles.field}>
              <Label htmlFor="uconnector-guided-mcp-auth-mode">{t('auth.mode')}</Label>
              <Select value={form.auth_mode} onValueChange={changeAuthMode}>
                <SelectTrigger id="uconnector-guided-mcp-auth-mode" fill>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="api_key_header">{t('auth.apiKeyHeader')}</SelectItem>
                  <SelectItem value="api_key_query">{t('auth.apiKeyQuery')}</SelectItem>
                  <SelectItem value="bearer">{t('auth.bearer')}</SelectItem>
                  <SelectItem value="none">{t('auth.none')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {form.auth_mode !== 'none' ? (
            <Field label={t('auth.apiKey')} description={credentialInputCopy.help}>
              <Input
                id="uconnector-guided-api-key"
                data-testid="uconnector-guided-api-key"
                name="connector-guided-api-secret"
                autoComplete="new-password"
                data-1p-ignore
                data-lpignore="true"
                value={form.api_key}
                type="password"
                placeholder={credentialInputCopy.placeholder}
                onChange={(event) => setForm({ ...form, api_key: event.target.value })}
              />
            </Field>
          ) : null}
          {!guidedSetupPlan.mcpUrl ? (
            <Field className={styles.wide} label={t('page.useCaseQuestion')}>
              <Input
                id="uconnector-guided-use-case"
                data-testid="uconnector-guided-use-case"
                value={setupForm.target_use_case}
                placeholder={t('page.useCasePlaceholder')}
                onChange={(event) =>
                  setSetupForm({ ...setupForm, target_use_case: event.target.value })
                }
              />
            </Field>
          ) : null}
        </div>

        <div className={styles.footer}>
          <div className={styles.between}>
            <div className={styles.grow}>
              {guidedSetupPlan.mcpUrl ? (
                <div>{t('mcp.discoverDescription')}</div>
              ) : guidedSetupPlan.isDolibarr ? (
                <div className={styles.text}>
                  <div className={styles.name}>{t('page.dolibarrDetected')}</div>
                  <div className={styles.hint}>
                    {t('page.dolibarrPlan', {
                      api: guidedSetupPlan.baseUrl || '-',
                      header: guidedSetupPlan.authHeaderName ?? '-',
                      swagger: guidedSetupPlan.openapiUrl || '-',
                    })}
                  </div>
                </div>
              ) : (
                <div className={styles.text}>
                  <div>{t('page.willVerify')}</div>
                  <div className={styles.hint}>
                    {t('page.planAuth', {
                      api: guidedSetupPlan.baseUrl || '-',
                      auth: guidedTargetForm.auth_mode,
                      header: guidedSetupPlan.authHeaderName || '-',
                    })}
                  </div>
                  <div className={styles.hint}>
                    {t('page.planSources', {
                      openapi: guidedSetupPlan.openapiUrl || t('page.detectAutomatically'),
                      postman: guidedTargetForm.postman_url || '-',
                      docs: guidedTargetForm.docs_url || '-',
                    })}
                  </div>
                </div>
              )}
            </div>
            <Button
              data-testid="uconnector-guided-run-setup"
              disabled={setupDisabled}
              onClick={handleRunSetupAssistant}
              size="sm"
              loading={busyAction === 'setup-run'}
              leadingIcon="entity.aiModel"
            >
              {t(guidedSetupPlan.mcpUrl ? 'mcp.discover' : 'auth.detectAndPrepare')}
            </Button>
          </div>
        </div>
      </PanelCard>

      <div className={styles.columns}>
        <PanelCard
          flush
          size="lg"
          title={t('page.connections')}
          aside={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.refresh"
              aria-label={t('refresh')}
              title={t('refresh')}
              onClick={() => loadConnections(selectedConnectionId)}
            />
          }
        >
          <div className={styles.list}>
            {isLoading ? (
              <div aria-busy="true">
                {[0, 1, 2].map((index) => (
                  <div key={index} className={styles.skeleton}>
                    <Skeleton size="sm" />
                    <Skeleton size="xs" />
                  </div>
                ))}
              </div>
            ) : connections.length === 0 ? (
              <div className={styles.empty}>
                <StateNotice kind="empty" message={t('page.noConnections')} />
              </div>
            ) : (
              connections.map((connection) => {
                const health = getUconnectorConnectionHealthView(connection, t)
                return (
                  <ListRow
                    key={connection.id}
                    data-testid="uconnector-connection-item"
                    data-connection-name={connection.display_name}
                    data-connection-status={health.overallStatus}
                    selected={selectedConnectionId === connection.id}
                    onClick={() => {
                      setSelectedConnectionId(connection.id)
                      setForm(connectionToForm(connection))
                      setSetupForm(emptySetupForm)
                      setSetupStaticHeadersDirty(false)
                    }}
                    disabled={busyAction !== null || isSaving}
                    title={connection.display_name}
                    trailing={
                      <Badge size="xs" tone={health.badgeTone}>
                        {health.label}
                      </Badge>
                    }
                    preview={connection.base_url}
                    meta={`${health.credentialLabel} · ${health.verificationLabel}`}
                  />
                )
              })
            )}
          </div>
        </PanelCard>

        <section className={styles.stackWide}>
          <FoldCard title={t('page.advancedSettings')}>
            <div className={styles.foldHead}>
              <div>
                {selectedConnection ? (
                  <div className={`${styles.inline} ${styles.hint}`}>
                    <Badge size="xs" tone={selectedConnectionHealth?.badgeTone ?? 'neutral'}>
                      {selectedConnectionHealth?.label}
                    </Badge>
                    {selectedConnection.last_discovered_at
                      ? t('page.discoveredAt', {
                          date: formatDisplayStamp(locale, selectedConnection.last_discovered_at, undefined, { style: STAMP.full, plain: true }),
                        })
                      : t('page.notDiscovered')}
                  </div>
                ) : null}
              </div>
              <div className={styles.inline}>
                <Button
                  variant="neutral"
                  data-testid="uconnector-test"
                  onClick={() => runAction('test')}
                  disabled={!selectedConnection || busyAction !== null || isSaving}
                  size="sm"
                  loading={busyAction === 'test'}
                  leadingIcon="action.approve"
                >
                  {connectionFormDirty ? t('page.saveAndVerify') : t('page.verify')}
                </Button>
                <Button
                  variant="neutral"
                  data-testid="uconnector-discover"
                  onClick={() => runAction('discover')}
                  disabled={!selectedConnection || busyAction !== null || isSaving}
                  size="sm"
                  loading={busyAction === 'discover'}
                  leadingIcon="action.search"
                >
                  {connectionFormDirty ? t('page.saveAndDiscover') : t('page.discover')}
                </Button>
                <Button
                  variant="neutral"
                  data-testid="uconnector-pause"
                  onClick={() => runAction('pause')}
                  disabled={!selectedConnection || busyAction !== null || isSaving}
                  size="sm"
                  leadingIcon={
                    selectedConnection?.status === 'paused' ? 'action.run' : 'status.paused'
                  }
                >
                  {selectedConnection?.status === 'paused' ? t('page.resume') : t('page.pause')}
                </Button>
                <Button
                  variant="danger"
                  data-testid="uconnector-delete"
                  onClick={() => setDeleteDialogOpen(true)}
                  disabled={!selectedConnection || busyAction !== null || isSaving}
                  size="sm"
                  leadingIcon="action.delete"
                >
                  {t('page.archive')}
                </Button>
              </div>
            </div>

            {selectedConnection && selectedConnectionHealth ? (
              <div className={styles.health} data-testid="uconnector-connection-health">
                <dl className={styles.healthFacts}>
                  <div>
                    <dt className={styles.label}>{t('page.credential')}</dt>
                    <dd className={styles.value} data-testid="uconnector-credential-state">
                      {selectedConnectionHealth.credentialLabel}
                    </dd>
                  </div>
                  <div>
                    <dt className={styles.label}>{t('page.lastVerified')}</dt>
                    <dd className={styles.value}>
                      {formatHealthTimestamp(
                        selectedConnection.health?.verified_at ?? null,
                        t('page.neverVerified'),
                        t,
                        locale
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className={styles.label}>{t('page.lastChecked')}</dt>
                    <dd className={styles.value}>
                      {formatHealthTimestamp(
                        selectedConnection.health?.checked_at ?? null,
                        t('page.neverChecked'),
                        t,
                        locale
                      )}
                    </dd>
                  </div>
                  {!mcpConnection ? (
                    <div className={styles.access}>
                      <div className={styles.between}>
                        <div>
                          <dt className={styles.label}>{t('access.read')}</dt>
                          <dd className={styles.value}>
                            {t(
                              selectedConnection.read_access.enabled ? 'state.enabled' : 'state.off'
                            )}
                          </dd>
                        </div>
                        <Switch
                          flush
                          data-testid="uconnector-read-access"
                          checked={selectedConnection.read_access.enabled}
                          disabled={busyAction !== null}
                          onCheckedChange={handleReadAccessChange}
                          aria-label={t('access.readAria')}
                        />
                      </div>
                      <p className={styles.hint}>
                        {selectedConnection.read_access.enabled
                          ? t('access.readEnabledReason')
                          : t('access.readDisabledReason')}
                      </p>
                    </div>
                  ) : null}
                  <div className={styles.access}>
                    <div className={styles.between}>
                      <div>
                        <dt className={styles.label}>{t('access.write')}</dt>
                        <dd className={styles.value}>
                          {t(
                            !mcpConnection && selectedConnection.write_access.enabled
                              ? 'state.enabled'
                              : 'state.off'
                          )}
                        </dd>
                      </div>
                      {!mcpConnection ? (
                        <Switch
                          flush
                          data-testid="uconnector-write-access"
                          checked={selectedConnection.write_access.enabled}
                          disabled={
                            busyAction !== null ||
                            (!selectedConnection.write_access.enabled &&
                              selectedConnection.overall_status !== 'connected')
                          }
                          onCheckedChange={handleWriteAccessChange}
                          aria-label={t('access.writeAria')}
                        />
                      ) : null}
                    </div>
                    <p className={styles.hint}>
                      {mcpConnection
                        ? t('mcp.writeOff')
                        : selectedConnection.write_access.enabled
                          ? t('access.writeEnabledReason')
                          : t('access.writeDisabledReason')}
                    </p>
                  </div>
                </dl>
                <p className={styles.text}>{selectedConnectionHealth.summary}</p>
                {selectedConnectionHealth.action ? (
                  <p className={styles.name}>{selectedConnectionHealth.action}</p>
                ) : null}
              </div>
            ) : null}

            <div className={styles.foldFields}>
              <Field label={t('page.displayName')}>
                <Input
                  id="uconnector-name"
                  data-testid="uconnector-name"
                  name="connector-display-label"
                  autoComplete="off"
                  value={form.display_name}
                  onChange={(event) => setForm({ ...form, display_name: event.target.value })}
                />
              </Field>
              <Field label={t('page.baseUrl')}>
                <Input
                  id="uconnector-base-url"
                  data-testid="uconnector-base-url"
                  value={form.base_url}
                  placeholder="https://api.example.com"
                  onChange={(event) => setForm({ ...form, base_url: event.target.value })}
                />
              </Field>
              <div className={styles.field}>
                <Label htmlFor="uconnector-auth-mode">{t('auth.mode')}</Label>
                <Select value={form.auth_mode} onValueChange={changeAuthMode}>
                  <SelectTrigger id="uconnector-auth-mode" data-testid="uconnector-auth-mode" fill>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="api_key_header">{t('auth.apiKeyHeader')}</SelectItem>
                    <SelectItem value="api_key_query">{t('auth.apiKeyQuery')}</SelectItem>
                    <SelectItem value="bearer">{t('auth.bearer')}</SelectItem>
                    <SelectItem value="none">{t('auth.none')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Field label={t('page.headerName')}>
                <Input
                  id="uconnector-auth-header"
                  data-testid="uconnector-auth-header"
                  value={form.auth_header_name}
                  disabled={form.auth_mode !== 'api_key_header'}
                  onChange={(event) => setForm({ ...form, auth_header_name: event.target.value })}
                />
              </Field>
              <Field label={t('page.queryParameter')}>
                <Input
                  id="uconnector-auth-query-param"
                  data-testid="uconnector-auth-query-param"
                  value={form.auth_query_param_name}
                  disabled={form.auth_mode !== 'api_key_query'}
                  onChange={(event) =>
                    setForm({ ...form, auth_query_param_name: event.target.value })
                  }
                />
              </Field>
              <Field label={t('page.valueTemplate')}>
                <Input
                  id="uconnector-auth-value-template"
                  data-testid="uconnector-auth-value-template"
                  value={form.auth_value_template}
                  disabled={busyAction !== null || isSaving}
                  placeholder={
                    form.auth_mode === 'bearer'
                      ? t('page.valueTemplateBearer')
                      : t('page.valueTemplateRaw')
                  }
                  onChange={(event) =>
                    setForm({ ...form, auth_value_template: event.target.value })
                  }
                />
              </Field>
              {form.auth_mode !== 'none' ? (
                <Field
                  className={styles.wide}
                  label={t('auth.apiKeyOrToken')}
                  description={credentialInputCopy.help}
                >
                  <Input
                    id="uconnector-api-key"
                    data-testid="uconnector-api-key"
                    name="connector-api-secret"
                    autoComplete="new-password"
                    data-1p-ignore
                    data-lpignore="true"
                    value={form.api_key}
                    type="password"
                    placeholder={credentialInputCopy.placeholder}
                    onChange={(event) => setForm({ ...form, api_key: event.target.value })}
                  />
                </Field>
              ) : null}
              <Field label={t('page.openapiUrl')}>
                <Input
                  id="uconnector-openapi"
                  data-testid="uconnector-openapi"
                  value={form.openapi_url}
                  onChange={(event) => setForm({ ...form, openapi_url: event.target.value })}
                />
              </Field>
              <Field label={t('page.postmanUrl')}>
                <Input
                  id="uconnector-postman"
                  data-testid="uconnector-postman"
                  value={form.postman_url}
                  onChange={(event) => setForm({ ...form, postman_url: event.target.value })}
                />
              </Field>
              <Field className={styles.wide} label={t('page.docsUrl')}>
                <Input
                  id="uconnector-docs"
                  data-testid="uconnector-docs"
                  value={form.docs_url}
                  onChange={(event) => setForm({ ...form, docs_url: event.target.value })}
                />
              </Field>
            </div>

            <div className={styles.foldSection}>
              <div className={styles.between}>
                <div>
                  <h3 className={styles.name}>{t('page.hatAssignment')}</h3>
                  <p className={styles.hint}>{t('page.hatHint')}</p>
                </div>
                <Input
                  value={hatFilter}
                  onChange={(event) => setHatFilter(event.target.value)}
                  placeholder={t('page.filterHats')}
                  aria-label={t('page.filterHats')}
                />
              </div>
              <div className={styles.hats}>
                {filteredHats.map((hat) => (
                  <label key={hat.id} className={styles.check}>
                    <Checkbox
                      flush
                      checked={form.hat_ids.includes(hat.id)}
                      onCheckedChange={() => toggleHat(hat.id)}
                    />
                    <span className={styles.oneLine}>{hat.name}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className={styles.foldFooter}>
              <Button
                onClick={handleSave}
                disabled={isSaving || busyAction !== null}
                data-testid="uconnector-save"
                size="sm"
                loading={isSaving}
              >
                {t('page.saveConnection')}
              </Button>
            </div>
          </FoldCard>

          {!mcpConnection ? (
            <PanelCard
              flush
              size="lg"
              title={t('page.setupProposal')}
              description={t('page.setupProposalHint')}
              actions={
                activeSetupRun ? (
                  <>
                    <Badge size="xs" tone={runTone(activeSetupRun.status)}>
                      {activeSetupRun.status}
                    </Badge>
                    <span className={styles.hint}>{activeSetupRun.stage}</span>
                  </>
                ) : null
              }
            >
              <div className={styles.body}>
                {activeSetupRun ? (
                  <div className={styles.box}>
                    <div className={styles.name}>
                      {textValue(activeSetupRun.detected_provider_label, t('page.providerNotYet'))}
                    </div>
                    <div className={styles.hint}>
                      {t('page.stage', {
                        stage: textValue(activeSetupRun.stage),
                        count: setupProposalResources.length,
                      })}
                    </div>
                  </div>
                ) : (
                  <StateNotice kind="empty" message={t('page.runSetupFirst')} />
                )}

                <div className={styles.folds}>
                  <FoldCard nested title={t('page.advancedSetup')}>
                    <div className={styles.innerFields}>
                      <Field label={t('page.targetUseCase')}>
                        <Input
                          id="uconnector-setup-use-case"
                          data-testid="uconnector-setup-use-case"
                          value={setupForm.target_use_case}
                          placeholder={t('page.targetUseCasePlaceholder')}
                          onChange={(event) =>
                            setSetupForm({ ...setupForm, target_use_case: event.target.value })
                          }
                        />
                      </Field>
                      <Field label={t('page.staticHeaders')}>
                        <Input
                          id="uconnector-setup-static-headers"
                          data-testid="uconnector-setup-static-headers"
                          value={setupForm.static_headers_json.replace(/\s+/g, ' ').trim()}
                          placeholder='{"DOLAPIENTITY":"1"}'
                          onChange={(event) => {
                            setSetupForm({ ...setupForm, static_headers_json: event.target.value })
                            setSetupStaticHeadersDirty(true)
                          }}
                        />
                      </Field>
                    </div>
                  </FoldCard>
                  <FoldCard
                    nested
                    title={t('page.importRecipe')}
                    description={t('page.importRecipeHint')}
                  >
                    <div className={styles.stack}>
                      <div className={styles.between}>
                        <label className={styles.checkInline}>
                          <Checkbox
                            flush
                            checked={recipeImportForm.use_connection_form}
                            onCheckedChange={(checked) =>
                              setRecipeImportForm({
                                ...recipeImportForm,
                                use_connection_form: checked === true,
                              })
                            }
                            data-testid="uconnector-recipe-use-connection-form"
                          />
                          {t('page.useConnectionForm')}
                        </label>
                      </div>
                      <div className={styles.split}>
                        <div className={styles.stack}>
                          <Field label={t('page.recipeArtifact')}>
                            <Textarea
                              data-testid="uconnector-recipe-import-json"
                              value={recipeImportForm.recipe_json}
                              onChange={(event) => {
                                setRecipeImportForm({
                                  ...recipeImportForm,
                                  recipe_json: event.target.value,
                                })
                                setSelectedRecipeImportResourceKeys(null)
                                setRecipeImportResult(null)
                              }}
                              placeholder='{"schema":"uconnector.recipe.v1","resources":[]}'
                              rows={6}
                              typography="code"
                            />
                          </Field>
                          {recipeImportResources.length > 0 ? (
                            <div
                              className={styles.box}
                              data-testid="uconnector-recipe-import-resources"
                            >
                              <div className={styles.between}>
                                <div className={styles.name}>{t('page.resourcesForImport')}</div>
                                <div className={styles.hint}>
                                  {selectedRecipeImportResourceCount} /{' '}
                                  {recipeImportResources.length}
                                </div>
                              </div>
                              <div className={styles.stackTight}>
                                {recipeImportResources.map((resource) => (
                                  <label key={resource.key} className={styles.check}>
                                    <Checkbox
                                      flush
                                      checked={selectedRecipeImportResourceKeySet.has(resource.key)}
                                      onCheckedChange={() =>
                                        toggleRecipeImportResource(resource.key)
                                      }
                                      data-testid={`uconnector-recipe-import-resource-${resource.key}`}
                                    />
                                    <span className={styles.grow}>
                                      <span className={styles.name}>{resource.displayName}</span>
                                      <span className={styles.hint}>
                                        {t('page.recipeCounts', {
                                          operations: resource.operationCount,
                                          maps: resource.fieldMapCount,
                                        })}
                                      </span>
                                    </span>
                                  </label>
                                ))}
                              </div>
                            </div>
                          ) : null}
                        </div>
                        <div className={styles.stackTight}>
                          <Button
                            variant="neutral"
                            data-testid="uconnector-preview-recipe-import"
                            disabled={busyAction !== null || !recipeImportForm.recipe_json.trim()}
                            onClick={() => handleImportRecipe('preview')}
                            size="sm"
                            loading={busyAction === 'recipe-import-preview'}
                            leadingIcon="action.show"
                          >
                            {t('page.previewImport')}
                          </Button>
                          <Button
                            data-testid="uconnector-apply-recipe-import"
                            disabled={busyAction !== null || !canApplyRecipeImport}
                            onClick={() => handleImportRecipe('apply')}
                            size="sm"
                            loading={busyAction === 'recipe-import-apply'}
                            leadingIcon="action.approve"
                          >
                            {t('page.applyRecipe')}
                          </Button>
                          {recipeImportResult ? (
                            <div className={styles.stackTight}>
                              <div
                                className={styles.box}
                                data-testid="uconnector-recipe-import-summary"
                              >
                                <div className={styles.between}>
                                  <span className={styles.name}>
                                    {textValue(
                                      recipeImportResult.display_name,
                                      t('page.importedRecipe')
                                    )}
                                  </span>
                                  <Badge
                                    size="xs"
                                    tone={recipeImportResult.valid === false ? 'danger' : 'neutral'}
                                  >
                                    {textValue(
                                      recipeImportResult.mode ?? recipeImportResult.status
                                    )}
                                  </Badge>
                                </div>
                                <div className={styles.hint}>
                                  <div>
                                    {t('page.recipeKey', {
                                      key: textValue(recipeImportResult.recipe_key),
                                    })}
                                  </div>
                                  <div>
                                    {t('page.recipeProvider', {
                                      label: textValue(recipeImportPreview.provider_label),
                                      key: textValue(recipeImportPreview.provider_key),
                                    })}
                                  </div>
                                  <div>
                                    {recipeImportResult.applied_resources
                                      ? t('page.recipeResourcesApplied', {
                                          count: textValue(recipeImportPreview.resource_count),
                                          applied: recipeImportResult.applied_resources.length,
                                        })
                                      : t('page.recipeResources', {
                                          count: textValue(recipeImportPreview.resource_count),
                                        })}
                                  </div>
                                  {Object.keys(recipeImportValidation).length > 0 ? (
                                    <div>
                                      {t('page.validation', {
                                        result: shortJson(recipeImportValidation),
                                      })}
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                              <Textarea
                                data-testid="uconnector-recipe-import-result"
                                value={JSON.stringify(recipeImportResult, null, 2)}
                                readOnly
                                rows={4}
                                typography="code"
                              />
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </FoldCard>
                </div>
              </div>
              <div className={styles.footerEnd}>
                <Button
                  variant="neutral"
                  data-testid="uconnector-run-setup-assistant"
                  disabled={setupDisabled}
                  onClick={handleRunSetupAssistant}
                  size="sm"
                  loading={busyAction === 'setup-run'}
                  leadingIcon="entity.aiModel"
                >
                  {t('auth.runSetupAssistant')}
                </Button>
                <Button
                  data-testid="uconnector-apply-setup"
                  disabled={
                    busyAction !== null ||
                    isSaving ||
                    !activeSetupRun ||
                    !['completed', 'applied'].includes(activeSetupRun.status) ||
                    !setupProposal ||
                    selectedSetupResourceKeys.length === 0 ||
                    setupProposalResources.some(
                      (resource) =>
                        selectedSetupResourceKeys.includes(String(resource.resource_key)) &&
                        resource.discovery_run_id === undefined
                    )
                  }
                  onClick={handleApplySetupRun}
                  size="sm"
                  loading={busyAction === 'setup-apply'}
                  leadingIcon="action.approve"
                >
                  {t('page.applySelected')}
                </Button>
                <Button
                  variant="neutral"
                  data-testid="uconnector-export-recipe"
                  disabled={!activeSetupRun || busyAction !== null}
                  onClick={() => handleExportSetup('recipe')}
                  size="sm"
                  leadingIcon="entity.codeFile"
                >
                  {t('page.recipe')}
                </Button>
                <Button
                  variant="neutral"
                  data-testid="uconnector-export-trace"
                  disabled={!activeSetupRun || busyAction !== null}
                  onClick={() => handleExportSetup('trace')}
                  size="sm"
                  leadingIcon="entity.codeFile"
                >
                  {t('page.trace')}
                </Button>
              </div>
              {activeSetupRun ? (
                <div className={styles.section}>
                  <div className={styles.split}>
                    <div className={styles.stack}>
                      {setupProposalResources.length === 0 ? (
                        <StateNotice kind="empty" message={t('page.noProposalResources')} />
                      ) : (
                        setupProposalResources.map((resource) => {
                          const key = String(resource.resource_key)
                          const activation = recordValue(resource.activation)
                          const operations = setupOperationRows(resource)
                          const fieldMaps = setupFieldMapRows(resource)
                          const syncRows = setupSyncProfileRows(resource)
                          const riskRows = setupRiskRows(resource)
                          return (
                            <div
                              key={key}
                              data-testid="uconnector-setup-resource-card"
                              data-resource-key={key}
                              className={styles.frame}
                            >
                              <div className={styles.frameHead}>
                                <div className={styles.grow}>
                                  <div className={styles.inline}>
                                    <span className={styles.name}>
                                      {String(resource.display_name || key)}
                                    </span>
                                    <Badge size="xs" icon={false}>
                                      {key}
                                    </Badge>
                                    <Badge size="xs" icon={false}>
                                      {textValue(resource.source_type, t('page.source'))}
                                    </Badge>
                                  </div>
                                  <div className={styles.hint}>
                                    {t('page.sourceOperations', {
                                      count: arrayValue(resource.operations_json).length,
                                    })}
                                  </div>
                                </div>
                                <label className={styles.checkInline}>
                                  <Checkbox
                                    flush
                                    data-testid="uconnector-setup-resource-checkbox"
                                    checked={selectedSetupResourceKeys.includes(key)}
                                    onCheckedChange={() => toggleSetupResource(key)}
                                  />
                                  {t('page.apply')}
                                </label>
                              </div>

                              <div className={styles.thirds}>
                                <div>
                                  <div className={styles.eyebrow}>{t('page.resource')}</div>
                                  <dl className={styles.facts}>
                                    <div className={styles.fact}>
                                      <dt className={styles.label}>{t('page.externalId')}</dt>
                                      <dd>{textValue(activation.external_id_path)}</dd>
                                    </div>
                                    <div className={styles.fact}>
                                      <dt className={styles.label}>{t('page.display')}</dt>
                                      <dd>{textValue(activation.display_path)}</dd>
                                    </div>
                                    <div className={styles.fact}>
                                      <dt className={styles.label}>{t('page.objectType')}</dt>
                                      <dd>{textValue(activation.object_type)}</dd>
                                    </div>
                                  </dl>
                                </div>

                                <div className={styles.twoThirds}>
                                  <div className={styles.eyebrow}>{t('page.operations')}</div>
                                  <div className={styles.tableBox}>
                                    <Table density="compact" appearance="quiet">
                                      <TableHeader>
                                        <TableRow>
                                          <TableHead>{t('page.role')}</TableHead>
                                          <TableHead>{t('page.method')}</TableHead>
                                          <TableHead>{t('page.path')}</TableHead>
                                          <TableHead>{t('page.root')}</TableHead>
                                        </TableRow>
                                      </TableHeader>
                                      <TableBody>
                                        {operations.length === 0 ? (
                                          <TableRow>
                                            <TableCell colSpan={4}>
                                              {t('page.noOperations')}
                                            </TableCell>
                                          </TableRow>
                                        ) : (
                                          operations.map((operation) => (
                                            <TableRow key={`${key}-${operation.role}`}>
                                              <TableCell>{operation.role}</TableCell>
                                              <TableCell>{operation.method}</TableCell>
                                              <TableCell>{operation.path}</TableCell>
                                              <TableCell>{operation.responseRoot || '-'}</TableCell>
                                            </TableRow>
                                          ))
                                        )}
                                      </TableBody>
                                    </Table>
                                  </div>
                                </div>
                              </div>

                              <div className={styles.halves}>
                                <div>
                                  <div className={styles.eyebrow}>{t('page.fieldMaps')}</div>
                                  <div className={styles.tableBox}>
                                    <Table density="compact" appearance="quiet">
                                      <TableHeader>
                                        <TableRow>
                                          <TableHead>{t('page.field')}</TableHead>
                                          <TableHead>{t('page.path')}</TableHead>
                                          <TableHead>{t('page.type')}</TableHead>
                                          <TableHead>{t('page.write')}</TableHead>
                                        </TableRow>
                                      </TableHeader>
                                      <TableBody>
                                        {fieldMaps.length === 0 ? (
                                          <TableRow>
                                            <TableCell colSpan={4}>
                                              {t('page.noFieldMaps')}
                                            </TableCell>
                                          </TableRow>
                                        ) : (
                                          fieldMaps.map((field, index) => (
                                            <TableRow
                                              key={`${key}-${textValue(field.field_key)}-${index}`}
                                            >
                                              <TableCell>{textValue(field.field_key)}</TableCell>
                                              <TableCell>
                                                {textValue(field.external_path)}
                                              </TableCell>
                                              <TableCell>{textValue(field.value_type)}</TableCell>
                                              <TableCell>
                                                {field.required_for_write
                                                  ? t('page.required')
                                                  : textValue(field.direction)}
                                              </TableCell>
                                            </TableRow>
                                          ))
                                        )}
                                      </TableBody>
                                    </Table>
                                  </div>
                                </div>

                                <div className={styles.stack}>
                                  <div>
                                    <div className={styles.eyebrow}>{t('page.syncProfile')}</div>
                                    <dl className={styles.facts}>
                                      {syncRows.length === 0 ? (
                                        <div className={styles.label}>
                                          {t('page.noSyncProfile')}
                                        </div>
                                      ) : (
                                        syncRows.map(([label, value]) => (
                                          <div
                                            key={`${key}-${String(label)}`}
                                            className={styles.fact}
                                          >
                                            <dt className={styles.label}>{String(label)}</dt>
                                            <dd>{textValue(value)}</dd>
                                          </div>
                                        ))
                                      )}
                                    </dl>
                                  </div>
                                  <div>
                                    <div className={styles.eyebrow}>{t('page.risks')}</div>
                                    <dl
                                      className={styles.facts}
                                      data-testid="uconnector-setup-risk-rows"
                                    >
                                      {riskRows.length === 0 ? (
                                        <div className={styles.label}>{t('page.noRisks')}</div>
                                      ) : (
                                        riskRows.map(([label, value]) => (
                                          <div
                                            key={`${key}-${String(label)}`}
                                            className={styles.fact}
                                          >
                                            <dt className={styles.label}>{String(label)}</dt>
                                            <dd>{shortJson(value)}</dd>
                                          </div>
                                        ))
                                      )}
                                    </dl>
                                  </div>
                                </div>
                              </div>
                            </div>
                          )
                        })
                      )}
                    </div>

                    <div className={styles.stack}>
                      <div className={styles.box}>
                        <div className={styles.eyebrow}>{t('page.provider')}</div>
                        <div className={styles.inline}>
                          <span className={styles.name}>
                            {activeSetupRun.detected_provider_label || t('page.providerNot')}
                          </span>
                          {activeSetupRun.detected_provider_confidence ? (
                            <Badge size="xs" icon={false}>
                              {activeSetupRun.detected_provider_confidence}
                            </Badge>
                          ) : null}
                        </div>
                        <div className={styles.hint}>
                          {t('page.selectedOf', {
                            selected: selectedSetupResourceKeys.length,
                            total: setupProposalResources.length,
                          })}
                        </div>
                      </div>

                      {setupUnsupportedOperations.length > 0 ? (
                        <div
                          className={styles.box}
                          data-testid="uconnector-setup-unsupported-operations"
                        >
                          <div className={styles.eyebrow}>{t('page.unsupported')}</div>
                          <div className={styles.stackTight}>
                            {setupUnsupportedOperations.map((operation, index) => (
                              <div key={index}>
                                <div className={styles.name}>
                                  {textValue(operation.method)} {textValue(operation.path)}
                                </div>
                                <div className={styles.label}>{textValue(operation.reason)}</div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      {setupRuns.length > 1 ? (
                        <div className={styles.box}>
                          <Label>{t('page.previousRuns')}</Label>
                          <Select
                            value={activeSetupRun.id}
                            onValueChange={(value) => {
                              const next = setupRuns.find((run) => run.id === value)
                              setActiveSetupRun(next ?? null)
                              const nextResources = Array.isArray(next?.proposal_json?.resources)
                                ? (next?.proposal_json?.resources as Array<Record<string, any>>)
                                : []
                              setSelectedSetupResourceKeys(
                                nextResources
                                  .map((resource) => String(resource.resource_key))
                                  .filter(Boolean)
                              )
                            }}
                          >
                            <SelectTrigger size="sm" fill aria-label={t('page.previousRuns')}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {setupRuns.map((run) => (
                                <SelectItem key={run.id} value={run.id}>
                                  {run.status} · {formatDisplayStamp(locale, run.created_at, undefined, { style: STAMP.full, plain: true })}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      ) : null}

                      <FoldCard
                        nested
                        title={t('page.debug')}
                        defaultOpen={Boolean(setupExportText || activeSetupRun.error_json)}
                      >
                        <div className={styles.stackTight}>
                          {setupTraceSummary.length > 0 ? (
                            <div className={styles.trace}>
                              {setupTraceSummary.map((entry, index) => (
                                <div key={index} className={styles.fact}>
                                  <span className={styles.label}>{textValue(entry.step)}</span>
                                  <span className={styles.oneLine}>{textValue(entry.message)}</span>
                                </div>
                              ))}
                            </div>
                          ) : null}
                          <Textarea
                            data-testid="uconnector-setup-output"
                            value={
                              setupExportText ||
                              JSON.stringify(
                                activeSetupRun.proposal_json || activeSetupRun.error_json || {},
                                null,
                                2
                              )
                            }
                            readOnly
                            rows={9}
                            typography="code"
                          />
                        </div>
                      </FoldCard>
                    </div>
                  </div>
                </div>
              ) : null}
            </PanelCard>
          ) : null}

          <div className={styles.columns}>
            <PanelCard
              flush
              size="lg"
              title={t('page.resources')}
              description={t('page.resourceTotals', {
                current: resources.filter((resource) => resource.discovery_current !== false)
                  .length,
                earlier: resources.filter((resource) => resource.discovery_current === false)
                  .length,
              })}
            >
              <div className={styles.list}>
                {resources.length === 0 ? (
                  <div className={styles.empty}>
                    <StateNotice kind="empty" message={t('page.noResources')} />
                  </div>
                ) : (
                  resources.map((resource) => (
                    <ListRow
                      key={resource.id}
                      data-testid="uconnector-resource-item"
                      data-resource-key={resource.resource_key}
                      selected={selectedResourceKey === resource.resource_key}
                      disabled={
                        resource.discovery_current === false || busyAction !== null || isSaving
                      }
                      onClick={() => {
                        setSelectedResourceKey(resource.resource_key)
                        setPreview(null)
                        if (mcpConnection) {
                          document
                            .getElementById(`uconnector-mcp-resource-${resource.id}`)
                            ?.scrollIntoView?.({ block: 'nearest' })
                        }
                      }}
                      title={resource.display_name}
                      trailing={
                        <Badge size="xs" icon={false}>
                          {activation?.activation.resource_key === resource.resource_key
                            ? t('page.active')
                            : resource.source_type}
                        </Badge>
                      }
                      meta={
                        <>
                          {t('page.operationCount', { count: resource.operations_json.length })}
                          {resource.discovery_current === false ? (
                            <>
                              {' · '}
                              <span>{t('page.superseded')}</span>
                            </>
                          ) : null}
                        </>
                      }
                    />
                  ))
                )}
              </div>
            </PanelCard>

            <div className={styles.stackWide}>
              {mcpConnection || selectedResource ? (
                <PanelCard
                  flush
                  size="lg"
                  data-testid="uconnector-operation-effects"
                  ref={mcpConnection ? mcpEffectsPanelRef : undefined}
                  tabIndex={mcpConnection ? -1 : undefined}
                  title={t(mcpConnection ? 'mcp.proposalTitle' : 'operation.title')}
                  description={
                    mcpConnection
                      ? t('mcp.reviewScope', {
                          host: maybeParseUrl(mcpConnection.mcp_url ?? '')?.host ?? '',
                          tenant: mcpConnection.tenant_id ?? t('mcp.currentTenant'),
                        })
                      : t('operation.description')
                  }
                  actions={
                    <>
                      {mcpConnection ? (
                        <div className={styles.inline}>
                          <Label htmlFor="uconnector-mcp-read-access">{t('access.read')}</Label>
                          <Switch
                            flush
                            id="uconnector-mcp-read-access"
                            data-testid="uconnector-read-access"
                            checked={mcpConnection.read_access.enabled}
                            disabled={busyAction !== null}
                            onCheckedChange={handleReadAccessChange}
                            aria-label={t('access.readAria')}
                          />
                        </div>
                      ) : selectedResource ? (
                        <Button
                          variant="neutral"
                          size="sm"
                          onClick={handleAssessOperationEffects}
                          disabled={
                            busyAction !== null ||
                            selectedResource.discovery_current === false ||
                            selectedResource.operations_json.length === 0
                          }
                          loading={busyAction === 'operation-effects-assess'}
                          leadingIcon="entity.aiModel"
                        >
                          {selectedResource.operations_json.every(
                            (operation) => operation.effect_assessment
                          )
                            ? t('operation.assessAgain')
                            : t('operation.assessAll')}
                        </Button>
                      ) : null}
                    </>
                  }
                >
                  {operationRows.length === 0 ? (
                    <div className={styles.empty}>
                      <StateNotice
                        kind="empty"
                        message={t(mcpConnection ? 'mcp.none' : 'operation.none')}
                      />
                    </div>
                  ) : (
                    <div className={styles.rows}>
                      {operationRows.map(({ resource, operation }) => {
                        const assessment = operation.effect_assessment
                        const hasUnknownEffect = assessment?.effects.includes('unknown') ?? false
                        const mcpReadAllowed =
                          assessment?.effects.length === 1 && assessment.effects[0] === 'read'
                        const description = mcpConnection
                          ? operation.description ||
                            operation.summary ||
                            t('mcp.descriptionUnavailable')
                          : operation.summary || operation.description
                        return (
                          <article
                            key={`${resource.id}:${operation.method}:${operation.path}`}
                            id={
                              mcpConnection ? `uconnector-mcp-resource-${resource.id}` : undefined
                            }
                            className={styles.operation}
                          >
                            <div className={styles.between}>
                              <div className={styles.grow}>
                                <div className={styles.inline}>
                                  <Badge size="xs" icon={false}>
                                    {operation.method.toUpperCase()}
                                  </Badge>
                                  <code className={styles.path}>
                                    {mcpConnection
                                      ? (operation.operation_id ?? operation.path)
                                      : operation.path}
                                  </code>
                                </div>
                                {description ? <p className={styles.text}>{description}</p> : null}
                              </div>
                              <div className={styles.inline}>
                                <span className={styles.hint}>
                                  {t(
                                    assessment?.authorization.enabled
                                      ? 'state.allowed'
                                      : 'state.off'
                                  )}
                                </span>
                                <Switch
                                  flush
                                  checked={assessment?.authorization.enabled ?? false}
                                  disabled={
                                    !assessment ||
                                    hasUnknownEffect ||
                                    busyAction !== null ||
                                    Boolean(mcpConnection && !mcpReadAllowed)
                                  }
                                  onCheckedChange={(enabled) =>
                                    handleOperationAuthorizationChange(resource, operation, enabled)
                                  }
                                  aria-label={t('operation.allowAria', {
                                    method: operation.method.toUpperCase(),
                                    path: operation.path,
                                  })}
                                />
                              </div>
                            </div>

                            {assessment ? (
                              <>
                                <div className={styles.inline}>
                                  {assessment.effects.map((effect) => (
                                    <Badge
                                      key={effect}
                                      size="xs"
                                      tone={
                                        effect === 'irreversible' ||
                                        effect === 'send_to_third_parties' ||
                                        effect === 'delete' ||
                                        effect === 'unknown'
                                          ? 'danger'
                                          : 'neutral'
                                      }
                                      icon={
                                        effect === 'irreversible' ||
                                        effect === 'send_to_third_parties' ||
                                        effect === 'delete' ||
                                        effect === 'unknown'
                                          ? undefined
                                          : false
                                      }
                                    >
                                      {t(OPERATION_EFFECT_MESSAGE_KEYS[effect])}
                                    </Badge>
                                  ))}
                                </div>
                                {!mcpConnection ? (
                                  <>
                                    <p className={styles.text}>{assessment.explanation}</p>
                                    <div className={`${styles.inline} ${styles.hint}`}>
                                      <span>
                                        {t('operation.assessedBy', {
                                          provider: assessment.provider,
                                          model: assessment.model,
                                        })}
                                      </span>
                                      <span>
                                        {t('operation.assessedAt', {
                                          date: formatAssessmentDate(
                                            assessment.classified_at,
                                            locale,
                                            t('dateUnavailable')
                                          ),
                                        })}
                                      </span>
                                      <span>
                                        {t('operation.sourceCheckedAt', {
                                          date: formatAssessmentDate(
                                            assessment.source_retrieved_at,
                                            locale,
                                            t('dateUnavailable')
                                          ),
                                        })}
                                      </span>
                                      {assessment.source_url ? (
                                        <a
                                          href={assessment.source_url}
                                          target="_blank"
                                          rel="noreferrer"
                                          className={styles.link}
                                        >
                                          {t('operation.providerSource')}
                                        </a>
                                      ) : (
                                        <span>{t('operation.sourceUnavailable')}</span>
                                      )}
                                    </div>
                                  </>
                                ) : null}
                              </>
                            ) : (
                              <StateNotice kind="partial" message={t('operation.notAssessed')} />
                            )}
                            <p className={styles.hint}>
                              {t(
                                mcpConnection && !mcpReadAllowed
                                  ? 'mcp.writeOff'
                                  : operationAuthorizationReasonKey(operation)
                              )}
                            </p>
                          </article>
                        )
                      })}
                    </div>
                  )}
                </PanelCard>
              ) : null}

              {!mcpConnection ? (
                <>
                  <PanelCard
                    flush
                    size="lg"
                    title={t('page.activation')}
                    actions={
                      <Badge size="xs" tone={activation ? 'success' : 'neutral'}>
                        {activation ? t('page.activated') : t('page.notActive')}
                      </Badge>
                    }
                  >
                    <div className={styles.fields}>
                      <Field label={t('page.externalIdPath')}>
                        <Input
                          data-testid="uconnector-external-id-path"
                          value={activationForm.external_id_path}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              external_id_path: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field label={t('page.displayPath')}>
                        <Input
                          data-testid="uconnector-display-path"
                          value={activationForm.display_path}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              display_path: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field label={t('page.saraObjectType')}>
                        <Input
                          data-testid="uconnector-object-type"
                          value={activationForm.object_type}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              object_type: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field className={styles.wide} label={t('page.listPath')}>
                        <Input
                          data-testid="uconnector-list-path"
                          value={activationForm.list_path}
                          onChange={(event) =>
                            setActivationForm({ ...activationForm, list_path: event.target.value })
                          }
                        />
                      </Field>
                      <Field label={t('page.responseRoot')}>
                        <Input
                          data-testid="uconnector-response-root"
                          value={activationForm.response_root_path}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              response_root_path: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field label={t('page.dateStartParam')}>
                        <Input
                          value={activationForm.date_start_param}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              date_start_param: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field label={t('page.dateEndParam')}>
                        <Input
                          value={activationForm.date_end_param}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              date_end_param: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field label={t('page.pageParam')}>
                        <Input
                          value={activationForm.page_param}
                          onChange={(event) =>
                            setActivationForm({ ...activationForm, page_param: event.target.value })
                          }
                        />
                      </Field>
                      <Field label={t('page.pageSizeParam')}>
                        <Input
                          value={activationForm.page_size_param}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              page_size_param: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field label={t('page.pageSize')}>
                        <Input
                          value={activationForm.page_size}
                          onChange={(event) =>
                            setActivationForm({ ...activationForm, page_size: event.target.value })
                          }
                        />
                      </Field>
                      <Field label={t('page.maxPages')}>
                        <Input
                          data-testid="uconnector-max-pages"
                          value={activationForm.max_pages}
                          onChange={(event) =>
                            setActivationForm({ ...activationForm, max_pages: event.target.value })
                          }
                        />
                      </Field>
                      <Field className={styles.wide} label={t('page.syncConfig')}>
                        <Textarea
                          data-testid="uconnector-sync-config"
                          value={activationForm.sync_config_json}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              sync_config_json: event.target.value,
                            })
                          }
                          placeholder='{"pagination_mode":"offset","offset_param":"start","offset_start":0,"offset_step":50}'
                          rows={5}
                          typography="code"
                        />
                      </Field>
                      <Field className={styles.wide} label={t('page.createPath')}>
                        <Input
                          data-testid="uconnector-create-path"
                          value={activationForm.create_path}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              create_path: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field className={styles.wide} label={t('page.updatePath')}>
                        <Input
                          data-testid="uconnector-update-path"
                          value={activationForm.update_path}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              update_path: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field className={styles.wide} label={t('page.commentPath')}>
                        <Input
                          data-testid="uconnector-comment-path"
                          value={activationForm.comment_path}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              comment_path: event.target.value,
                            })
                          }
                        />
                      </Field>
                      <Field
                        className={styles.wide}
                        label={t('page.deletePath')}
                        description={t('page.deletePathHint')}
                      >
                        <Input
                          data-testid="uconnector-delete-path"
                          value={activationForm.delete_path}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              delete_path: event.target.value,
                            })
                          }
                          placeholder="/records/{id}"
                        />
                      </Field>
                      <Field className={styles.wide} label={t('page.indexedFieldMaps')}>
                        <Textarea
                          data-testid="uconnector-field-maps"
                          value={activationForm.field_maps_json}
                          onChange={(event) =>
                            setActivationForm({
                              ...activationForm,
                              field_maps_json: event.target.value,
                            })
                          }
                          placeholder='[{"field_key":"invoice_date","external_path":"date","value_type":"date","direction":"read"}]'
                          rows={5}
                          typography="code"
                        />
                      </Field>
                    </div>
                    <div className={styles.footerEnd}>
                      <Button
                        variant="neutral"
                        data-testid="uconnector-preview"
                        disabled={
                          !selectedConnection || !selectedResourceKey || busyAction !== null
                        }
                        onClick={() => runAction('preview')}
                        size="sm"
                        loading={busyAction === 'preview'}
                        leadingIcon="action.show"
                      >
                        {t('page.preview')}
                      </Button>
                      <Button
                        data-testid="uconnector-save-activation"
                        disabled={
                          !selectedConnection || !selectedResourceKey || busyAction !== null
                        }
                        onClick={handleActivateResource}
                        size="sm"
                        loading={busyAction === 'activate'}
                        leadingIcon="action.save"
                      >
                        {t('page.saveActivation')}
                      </Button>
                    </div>
                  </PanelCard>

                  <div className={styles.pair}>
                    <PanelCard flush size="lg" title={t('page.preview')}>
                      <div className={styles.body}>
                        <Textarea
                          aria-label={t('page.preview')}
                          data-testid="uconnector-preview-output"
                          value={preview ? JSON.stringify(preview, null, 2) : ''}
                          readOnly
                          rows={12}
                          typography="code"
                          placeholder={t('page.previewPlaceholder')}
                        />
                      </div>
                    </PanelCard>

                    <PanelCard flush size="lg" title={t('page.manualSync')}>
                      <div className={styles.fields}>
                        <Field label={t('page.windowStart')}>
                          <Input
                            type="datetime-local"
                            value={syncWindowStart}
                            onChange={(event) => setSyncWindowStart(event.target.value)}
                          />
                        </Field>
                        <Field label={t('page.windowEnd')}>
                          <Input
                            type="datetime-local"
                            value={syncWindowEnd}
                            onChange={(event) => setSyncWindowEnd(event.target.value)}
                          />
                        </Field>
                        {syncEstimate ? (
                          <div className={`${styles.box} ${styles.wide}`}>
                            <div className={styles.inline}>
                              <Badge size="xs" icon={false}>
                                {t('page.coverage', { mode: syncEstimate.coverage_mode })}
                              </Badge>
                              <span>
                                {t('page.cachedRecords', {
                                  count: syncEstimate.cached_record_count,
                                })}
                              </span>
                              <span>
                                {t('page.pagination', {
                                  mode: syncEstimate.pagination.mode,
                                  size: String(syncEstimate.pagination.page_size),
                                  pages: String(syncEstimate.pagination.max_pages),
                                })}
                              </span>
                              {syncEstimate.remote_estimated_count !== null ? (
                                <span>
                                  {t('page.remoteEstimate', {
                                    count: syncEstimate.remote_estimated_count,
                                  })}
                                </span>
                              ) : null}
                            </div>
                            {syncEstimate.coverage_mode !== 'complete' ? (
                              <p className={styles.warn}>{t('page.coverageIncomplete')}</p>
                            ) : null}
                            {syncEstimate.last_sync_run ? (
                              <div className={styles.between}>
                                <div>
                                  <p className={styles.name}>
                                    {syncEstimate.last_sync_run.result_json.completion_state ??
                                      syncEstimate.last_sync_run.status}
                                  </p>
                                  <p className={styles.hint}>
                                    {t('page.runTotals', {
                                      records: syncEstimate.last_sync_run.record_count,
                                      pages: syncEstimate.last_sync_run.page_count,
                                    })}
                                  </p>
                                </div>
                                {syncEstimate.last_sync_run.status === 'running' ? (
                                  <Button
                                    variant="neutral"
                                    size="sm"
                                    onClick={() =>
                                      void handleCancelSync(syncEstimate.last_sync_run!)
                                    }
                                  >
                                    {t('page.cancelSync')}
                                  </Button>
                                ) : syncEstimate.last_sync_run.result_json.resumable ? (
                                  <Button
                                    variant="neutral"
                                    size="sm"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      void handleSyncResource(syncEstimate.last_sync_run!)
                                    }
                                  >
                                    {t('page.continueSync')}
                                  </Button>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                      <div className={styles.footerEnd}>
                        <Button
                          variant="neutral"
                          disabled={!activation || (busyAction !== null && busyAction !== 'sync')}
                          onClick={handleEstimateSync}
                          size="sm"
                          loading={busyAction === 'sync-estimate'}
                          leadingIcon="action.refresh"
                        >
                          {t('page.estimate')}
                        </Button>
                        <Button
                          data-testid="uconnector-run-sync"
                          disabled={!activation || busyAction !== null}
                          onClick={() => void handleSyncResource()}
                          size="sm"
                          loading={busyAction === 'sync'}
                          leadingIcon="action.refresh"
                        >
                          {t('page.runSync')}
                        </Button>
                      </div>
                    </PanelCard>
                  </div>

                  <PanelCard flush size="lg" title={t('page.records')}>
                    <div className={styles.filters}>
                      <Input
                        data-testid="uconnector-record-search"
                        value={recordSearch}
                        onChange={(event) => setRecordSearch(event.target.value)}
                        placeholder={t('page.searchRecords')}
                        aria-label={t('page.searchRecords')}
                        size="sm"
                      />
                      <Input
                        data-testid="uconnector-record-field-key"
                        value={recordFieldKey}
                        onChange={(event) => setRecordFieldKey(event.target.value)}
                        placeholder={t('page.fieldKey')}
                        aria-label={t('page.fieldKey')}
                        size="sm"
                      />
                      <Select
                        value={recordFilterOperator}
                        onValueChange={(value) =>
                          setRecordFilterOperator(value as UconnectorRecordFieldFilterOperator)
                        }
                      >
                        <SelectTrigger
                          size="sm"
                          fill
                          aria-label={t('page.filterOperator')}
                          data-testid="uconnector-record-filter-operator"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="contains">{t('page.contains')}</SelectItem>
                          <SelectItem value="eq">{t('page.equals')}</SelectItem>
                          <SelectItem value="gte">{t('page.gte')}</SelectItem>
                          <SelectItem value="lte">{t('page.lte')}</SelectItem>
                          <SelectItem value="gt">{t('page.gt')}</SelectItem>
                          <SelectItem value="lt">{t('page.lt')}</SelectItem>
                          <SelectItem value="not_empty">{t('page.notEmpty')}</SelectItem>
                          <SelectItem value="is_empty">{t('page.empty')}</SelectItem>
                        </SelectContent>
                      </Select>
                      <Input
                        data-testid="uconnector-record-filter-value"
                        value={recordFilterValue}
                        onChange={(event) => setRecordFilterValue(event.target.value)}
                        placeholder={t('page.value')}
                        aria-label={t('page.value')}
                        size="sm"
                        disabled={['is_empty', 'not_empty'].includes(recordFilterOperator)}
                      />
                      <Input
                        data-testid="uconnector-record-sort-field"
                        value={recordSortField}
                        onChange={(event) => setRecordSortField(event.target.value)}
                        placeholder={t('page.sortField')}
                        aria-label={t('page.sortField')}
                        size="sm"
                      />
                      <Select
                        value={recordSortDirection}
                        onValueChange={(value) => setRecordSortDirection(value as 'asc' | 'desc')}
                      >
                        <SelectTrigger
                          size="sm"
                          fill
                          aria-label={t('page.sortDirection')}
                          data-testid="uconnector-record-sort-direction"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="desc">{t('page.desc')}</SelectItem>
                          <SelectItem value="asc">{t('page.asc')}</SelectItem>
                        </SelectContent>
                      </Select>
                      <Button
                        variant="neutral"
                        onClick={refreshRecords}
                        disabled={!activation}
                        data-testid="uconnector-refresh-records"
                        size="sm"
                        iconOnly
                        icon="action.refresh"
                        aria-label={t('refresh')}
                        title={t('refresh')}
                      />
                    </div>
                    <div className={`${styles.list} ${styles.scroll}`}>
                      {records.length === 0 ? (
                        <div className={styles.empty}>
                          <StateNotice kind="empty" message={t('page.noRecords')} />
                        </div>
                      ) : (
                        records.map((record) => (
                          <ListRow
                            key={record.id}
                            data-testid="uconnector-record-item"
                            data-external-id={record.external_id}
                            selected={selectedRecordDetail?.record.id === record.id}
                            onClick={() => void handleSelectRecord(record)}
                            title={record.display_name || record.external_id}
                            meta={`${record.external_id} · ${formatDisplayStamp(locale, record.last_synced_at, undefined, { style: STAMP.full, plain: true })}`}
                          />
                        ))
                      )}
                    </div>
                    {selectedRecordDetail ? (
                      <div className={styles.halves}>
                        <div>
                          <h3 className={styles.eyebrow}>{t('page.fieldIndex')}</h3>
                          <div className={`${styles.tableBox} ${styles.scroll}`}>
                            {selectedRecordDetail.field_index.length === 0 ? (
                              <div className={styles.empty}>
                                <StateNotice kind="empty" message={t('page.noFields')} />
                              </div>
                            ) : (
                              selectedRecordDetail.field_index.map((field) => (
                                <div key={field.id} className={styles.indexRow}>
                                  <span className={styles.name}>{field.field_key}</span>
                                  <span className={styles.label}>
                                    {field.value_text ??
                                      field.value_number ??
                                      field.value_date ??
                                      String(field.value_bool ?? '')}
                                  </span>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                        <div>
                          <h3 className={styles.eyebrow}>{t('page.rawPayload')}</h3>
                          <Textarea
                            aria-label={t('page.rawPayload')}
                            value={JSON.stringify(
                              selectedRecordDetail.record.payload_json,
                              null,
                              2
                            )}
                            readOnly
                            rows={9}
                            typography="code"
                          />
                        </div>
                      </div>
                    ) : null}
                  </PanelCard>

                  <PanelCard
                    flush
                    size="lg"
                    title={t('page.writePreviews')}
                    description={
                      <>
                        {t('page.writePreviewsHint')}{' '}
                        {selectedConnection?.write_access.enabled
                          ? t('page.writeOnHint')
                          : t('page.writeOffHint')}
                      </>
                    }
                    actions={
                      <Button asChild size="sm" variant="neutral">
                        <Link href="/chat">{t('page.openSara')}</Link>
                      </Button>
                    }
                  >
                    <div className={styles.fields}>
                      <div className={styles.stackTight}>
                        <Label>{t('page.operation')}</Label>
                        <Select
                          value={writeForm.operation_role}
                          onValueChange={(value) => {
                            setWriteProposal(null)
                            setWriteForm({
                              ...writeForm,
                              operation_role: value as UconnectorWriteOperationRole,
                            })
                          }}
                        >
                          <SelectTrigger
                            size="sm"
                            fill
                            aria-label={t('page.operation')}
                            data-testid="uconnector-write-operation"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="create">{t('page.create')}</SelectItem>
                            <SelectItem value="update">{t('page.update')}</SelectItem>
                            <SelectItem value="comment">{t('page.comment')}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className={styles.stackTight}>
                        <Label>{t('page.record')}</Label>
                        <Select
                          value={writeForm.record_id || NO_RECORD}
                          onValueChange={(value) => {
                            const record = records.find((item) => item.id === value)
                            setWriteProposal(null)
                            setWriteForm({
                              ...writeForm,
                              record_id: value === NO_RECORD ? '' : value,
                              target_external_id: record?.external_id ?? '',
                            })
                          }}
                        >
                          <SelectTrigger
                            size="sm"
                            fill
                            aria-label={t('page.record')}
                            data-testid="uconnector-write-record"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NO_RECORD}>{t('page.noLocalRecord')}</SelectItem>
                            {records.map((record) => (
                              <SelectItem key={record.id} value={record.id}>
                                {record.display_name || record.external_id}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <Field label={t('page.targetId')}>
                        <Input
                          data-testid="uconnector-write-target-id"
                          value={writeForm.target_external_id}
                          onChange={(event) => {
                            setWriteProposal(null)
                            setWriteForm({ ...writeForm, target_external_id: event.target.value })
                          }}
                        />
                      </Field>
                      <div className={`${styles.field} ${styles.wide}`}>
                        <Label>{t('page.writeIntent')}</Label>
                        <div className={styles.intent}>
                          <Textarea
                            data-testid="uconnector-write-intent"
                            value={writeIntent}
                            onChange={(event) => {
                              setWriteIntent(event.target.value)
                              setWriteProposal(null)
                            }}
                            placeholder={t('page.writeIntentPlaceholder')}
                            rows={3}
                          />
                          <Button
                            variant="neutral"
                            data-testid="uconnector-propose-write-payload"
                            disabled={
                              !selectedConnection?.write_access.enabled ||
                              !activation ||
                              busyAction !== null ||
                              !writeIntent.trim()
                            }
                            onClick={handleProposeWritePayload}
                            size="sm"
                            loading={busyAction === 'write-propose'}
                            leadingIcon="entity.aiModel"
                          >
                            {t('page.proposePayload')}
                          </Button>
                        </div>
                      </div>
                      <Field className={styles.wide} label={t('page.payloadJson')}>
                        <Textarea
                          data-testid="uconnector-write-payload"
                          value={writeForm.payload_json}
                          onChange={(event) => {
                            setWriteProposal(null)
                            setWriteForm({ ...writeForm, payload_json: event.target.value })
                          }}
                          rows={5}
                          typography="code"
                        />
                      </Field>
                    </div>
                    {writeProposal ? (
                      <div
                        className={styles.section}
                        data-testid="uconnector-write-proposal-result"
                      >
                        <div className={styles.between}>
                          <div>
                            <Label>{t('page.proposedPayload')}</Label>
                            {writeProposal.confidence ? (
                              <div className={styles.hint}>
                                {t('page.confidence', {
                                  value: textValue(writeProposal.confidence),
                                })}
                              </div>
                            ) : null}
                          </div>
                          <Button
                            size="sm"
                            variant="neutral"
                            data-testid="uconnector-use-proposed-write-payload"
                            disabled={!proposedWritePayload}
                            onClick={handleUseWriteProposalPayload}
                          >
                            {t('page.usePayload')}
                          </Button>
                        </div>
                        <div className={styles.split}>
                          <Textarea
                            data-testid="uconnector-write-proposed-payload"
                            value={
                              proposedWritePayload
                                ? JSON.stringify(proposedWritePayload, null, 2)
                                : JSON.stringify(writeProposal, null, 2)
                            }
                            readOnly
                            rows={6}
                            typography="code"
                          />
                          <div className={styles.stack}>
                            <div>
                              <div className={styles.eyebrow}>{t('page.missingFields')}</div>
                              {proposedWriteMissingFields.length === 0 ? (
                                <div className={styles.hint}>{t('page.noneReported')}</div>
                              ) : (
                                <div className={styles.stackTight}>
                                  {proposedWriteMissingFields.map((field, index) => (
                                    <div key={index} className={styles.path}>
                                      {shortJson(field)}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                            <div>
                              <div className={styles.eyebrow}>{t('page.risk')}</div>
                              <Textarea
                                data-testid="uconnector-write-proposal-risk"
                                value={
                                  proposedWriteRisk
                                    ? JSON.stringify(proposedWriteRisk, null, 2)
                                    : ''
                                }
                                readOnly
                                rows={3}
                                typography="code"
                              />
                            </div>
                          </div>
                        </div>
                      </div>
                    ) : null}
                    {writePreview ? (
                      <div className={styles.section}>
                        <Label>{t('page.previewResult')}</Label>
                        <Textarea
                          data-testid="uconnector-write-preview-output"
                          value={JSON.stringify(writePreview, null, 2)}
                          readOnly
                          rows={6}
                          typography="code"
                        />
                      </div>
                    ) : null}
                    <div className={styles.footerEnd}>
                      <Button
                        variant="neutral"
                        data-testid="uconnector-validate-write"
                        disabled={
                          !selectedConnection?.write_access.enabled ||
                          !activation ||
                          busyAction !== null
                        }
                        onClick={handlePreviewWriteRequest}
                        size="sm"
                        loading={busyAction === 'write-preview'}
                        leadingIcon="action.show"
                      >
                        {t('page.validate')}
                      </Button>
                      <Button
                        data-testid="uconnector-create-write-request"
                        disabled={
                          !selectedConnection?.write_access.enabled ||
                          !activation ||
                          busyAction !== null
                        }
                        onClick={handleCreateWriteRequest}
                        size="sm"
                        loading={busyAction === 'write-create'}
                        leadingIcon="action.send"
                      >
                        {t('page.createPreview')}
                      </Button>
                    </div>
                    <div className={styles.rows}>
                      {writeRequests.length === 0 ? (
                        <div className={styles.empty}>
                          <StateNotice kind="empty" message={t('page.noWriteRequests')} />
                        </div>
                      ) : (
                        writeRequests.map((request) => (
                          <div key={request.id} className={styles.operation}>
                            <div className={styles.between}>
                              <div className={styles.inline}>
                                <Badge size="xs" icon={false}>
                                  {request.operation_role}
                                </Badge>
                                <Badge
                                  size="xs"
                                  tone={request.status === 'failed' ? 'danger' : 'neutral'}
                                >
                                  {request.status}
                                </Badge>
                                <span className={styles.hint}>
                                  {formatDisplayStamp(locale, request.created_at, undefined, { style: STAMP.full, plain: true })}
                                </span>
                              </div>
                              <div className={styles.inline}>
                                <Button
                                  size="sm"
                                  variant="neutral"
                                  data-testid="uconnector-write-cancel"
                                  disabled={
                                    !['draft', 'previewed', 'approved', 'failed'].includes(
                                      request.status
                                    ) || busyAction !== null
                                  }
                                  onClick={() => handleCancelWriteRequest(request.id)}
                                >
                                  {t('page.cancel')}
                                </Button>
                              </div>
                            </div>
                            <Textarea
                              value={JSON.stringify(
                                request.error_json ?? request.response_json ?? request.diff_json,
                                null,
                                2
                              )}
                              readOnly
                              rows={4}
                              typography="code"
                            />
                          </div>
                        ))
                      )}
                    </div>
                  </PanelCard>
                </>
              ) : null}
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
