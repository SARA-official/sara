'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'

import {
  Alert,
  Avatar,
  Badge,
  Button,
  Checkbox,
  Combobox,
  Field,
  Input,
  PanelCard,
  StateNotice,
} from '@/design-system'
import { useTaskAssigneeOptions } from '@/features/tasks/data/use-task-assignee-options'
import {
  assignCompanyAssignee,
  getCompanyAssignments,
  removeCompanyAssignment,
  updateCompanyAssignment,
  type CompanyAssignment,
  type CompanyAssigneeKind,
} from '@/lib/api/company-assignees'

import { PanelLoading } from './PanelParts'
import panelStyles from './detail-panels.module.css'
import styles from './company-assignments.module.css'

interface CompanyAssignmentsPanelProps {
  companyId: string
}

function assignmentValue(kind: CompanyAssigneeKind, id: string): string {
  return `${kind}:${id}`
}

function parseAssignmentValue(value: string): { kind: CompanyAssigneeKind; id: string } | null {
  const separator = value.indexOf(':')
  if (separator <= 0) return null
  const kind = value.slice(0, separator)
  const id = value.slice(separator + 1)
  return (kind === 'user' || kind === 'agent') && id ? { kind, id } : null
}

function AssignmentRow({
  assignment,
  companyId,
  onChanged,
}: {
  assignment: CompanyAssignment
  companyId: string
  onChanged: () => Promise<void>
}) {
  const t = useTranslations('crm.companiesWorkspace.assignments')
  const format = useFormatter()
  const [role, setRole] = useState(assignment.role ?? '')
  const [primary, setPrimary] = useState(assignment.is_primary)
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState(false)
  const [editing, setEditing] = useState(false)
  const changed = role.trim() !== (assignment.role ?? '') || primary !== assignment.is_primary
  const inactive = assignment.assignee.status !== 'active'

  useEffect(() => {
    setRole(assignment.role ?? '')
    setPrimary(assignment.is_primary)
  }, [assignment])

  const save = async () => {
    if (!changed) return
    setSaving(true)
    setError(false)
    try {
      await updateCompanyAssignment(companyId, assignment.id, {
        role: role.trim() || null,
        is_primary: primary,
      })
      await onChanged()
      setEditing(false)
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    setRemoving(true)
    setError(false)
    try {
      await removeCompanyAssignment(companyId, assignment.id)
      await onChanged()
    } catch {
      setError(true)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <li className={styles.assignmentRow}>
      <div className={styles.identity}>
        <Avatar size="xs" name={assignment.assignee.display_name || t('unknownName')} decorative />
        <span className={panelStyles.copy}>
          <span className={styles.nameLine}>
            <strong className={panelStyles.rowTitle}>
              {assignment.assignee.display_name || t('unknownName')}
            </strong>
            {assignment.role ? (
              <span className={panelStyles.rowMeta}>{assignment.role}</span>
            ) : null}
            <Badge size="xs" icon={false}>
              {t(assignment.assignee.kind)}
            </Badge>
            {inactive ? (
              <Badge size="xs" tone="warning">
                {t('inactive')}
              </Badge>
            ) : null}
            {assignment.is_primary ? (
              <Badge size="xs" tone="info" icon={false}>
                {t('primary')}
              </Badge>
            ) : null}
          </span>
          <span className={panelStyles.rowMeta}>
            {t('createdMeta', {
              actor: assignment.created_by?.display_name || t('actorUnknown'),
              date: format.dateTime(new Date(assignment.created_at), {
                dateStyle: 'medium',
                timeStyle: 'short',
              }),
            })}
          </span>
        </span>
        {!editing ? (
          <Button size="xs" variant="ghost" onClick={() => setEditing(true)}>
            {t('edit')}
          </Button>
        ) : null}
      </div>

      {editing ? (
        <div className={panelStyles.addForm}>
          <Field label={t('roleLabel')}>
            <Input
              size="sm"
              value={role}
              onChange={(event) => setRole(event.target.value)}
              placeholder={t('rolePlaceholder')}
              disabled={saving || removing}
            />
          </Field>
          <label className={styles.checkboxLabel}>
            <Checkbox
              size="sm"
              checked={primary}
              onCheckedChange={(checked) => setPrimary(checked === true)}
              disabled={saving || removing}
            />
            <span>{t('primary')}</span>
          </label>
          <div className={styles.rowActions}>
            <Button
              size="sm"
              loading={saving}
              disabled={!changed || removing}
              onClick={() => void save()}
            >
              {t('save')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={saving || removing}
              onClick={() => {
                setRole(assignment.role ?? '')
                setPrimary(assignment.is_primary)
                setError(false)
                setEditing(false)
              }}
            >
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="alert"
              loading={removing}
              disabled={saving}
              onClick={() => void remove()}
            >
              {t('remove')}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? <Alert tone="danger" density="compact" description={t('mutationFailed')} /> : null}
    </li>
  )
}

export function CompanyAssignmentsPanel({ companyId }: CompanyAssignmentsPanelProps) {
  const t = useTranslations('crm.companiesWorkspace.assignments')
  const roster = useTaskAssigneeOptions()
  const [result, setResult] = useState<{
    companyId: string
    page: { items: CompanyAssignment[]; total: number }
  } | null>(null)
  const requestSequence = useRef(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [adding, setAdding] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [role, setRole] = useState('')
  const [primary, setPrimary] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [mutationError, setMutationError] = useState(false)
  const [alreadyExists, setAlreadyExists] = useState(false)
  const page = result?.companyId === companyId ? result.page : null

  const load = useCallback(async () => {
    const sequence = ++requestSequence.current
    setLoading(true)
    setLoadError(false)
    try {
      const nextPage = await getCompanyAssignments(companyId)
      if (sequence !== requestSequence.current) return
      setResult({ companyId, page: nextPage })
    } catch {
      if (sequence !== requestSequence.current) return
      setLoadError(true)
    } finally {
      if (sequence === requestSequence.current) setLoading(false)
    }
  }, [companyId])

  useEffect(() => {
    void load()
    return () => {
      requestSequence.current += 1
    }
  }, [load])

  const assignedValues = useMemo(
    () =>
      new Set(
        page?.items.map((item) => assignmentValue(item.assignee.kind, item.assignee.id)) ?? []
      ),
    [page]
  )
  const options = useMemo(
    () =>
      (roster.data ?? [])
        .map((option) => ({
          label: option.label,
          description: t(option.kind),
          value: assignmentValue(option.kind, option.id),
        }))
        .filter((option) => !assignedValues.has(option.value)),
    [assignedValues, roster.data, t]
  )

  const closeAdd = () => {
    setAdding(false)
    setSelected(null)
    setRole('')
    setPrimary(false)
    setMutationError(false)
    setAlreadyExists(false)
  }

  const countText = page ? (page.total > 0 ? String(page.total) : '') : '?'
  const countDescription = loadError ? t('loadFailed') : t('loading')

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!selected) return
    const target = parseAssignmentValue(selected)
    if (!target) return
    setSubmitting(true)
    setMutationError(false)
    setAlreadyExists(false)
    try {
      const result = await assignCompanyAssignee(companyId, {
        assignee_kind: target.kind,
        assignee_id: target.id,
        role: role.trim() || null,
        is_primary: primary,
      })
      if (!result.created) setAlreadyExists(true)
      await load()
      if (result.created) closeAdd()
    } catch {
      setMutationError(true)
    } finally {
      setSubmitting(false)
    }
  }

  const cardActions = (
    <div className={panelStyles.cardActions}>
      <Button
        size="sm"
        variant="secondary"
        leadingIcon="action.create"
        aria-expanded={adding}
        onClick={() => (adding ? closeAdd() : setAdding(true))}
      >
        {t('add')}
      </Button>
    </div>
  )

  return (
    <PanelCard
      title={t('heading')}
      icon="entity.employee"
      description={t('description')}
      aside={
        <span
          aria-label={page ? undefined : countDescription}
          title={page ? undefined : countDescription}
        >
          {countText}
        </span>
      }
      actions={cardActions}
    >
      {adding ? (
        <form className={panelStyles.addForm} onSubmit={submit}>
          <Combobox
            size="sm"
            value={selected}
            onValueChange={setSelected}
            options={options}
            label={t('selectLabel')}
            placeholder={t('selectPlaceholder')}
            searchLabel={t('searchLabel')}
            searchPlaceholder={t('searchPlaceholder')}
            emptyMessage={roster.isError ? t('rosterFailed') : t('emptyOptions')}
            loading={roster.isLoading}
            disabled={submitting || roster.isError}
          />
          <Field label={t('roleLabel')}>
            <Input
              size="sm"
              value={role}
              onChange={(event) => setRole(event.target.value)}
              placeholder={t('rolePlaceholder')}
              disabled={submitting}
            />
          </Field>
          <label className={styles.checkboxLabel}>
            <Checkbox
              size="sm"
              checked={primary}
              onCheckedChange={(checked) => setPrimary(checked === true)}
              disabled={submitting}
            />
            <span>{t('primary')}</span>
          </label>
          <div className={styles.rowActions}>
            <Button
              type="submit"
              size="sm"
              loading={submitting}
              disabled={!selected}
            >
              {t('add')}
            </Button>
            <Button size="sm" variant="ghost" onClick={closeAdd} disabled={submitting}>
              {t('cancel')}
            </Button>
          </div>
          {alreadyExists ? (
            <Alert tone="info" density="compact" description={t('alreadyExists')} />
          ) : null}
          {roster.isError ? (
            <StateNotice
              kind="error"
              message={t('rosterFailed')}
              action={{ label: t('retry'), onAction: () => void roster.refetch() }}
            />
          ) : null}
          {mutationError ? (
            <Alert tone="danger" density="compact" description={t('mutationFailed')} />
          ) : null}
        </form>
      ) : null}

      {loading ? <PanelLoading label={t('loading')} rows={2} /> : null}
      {loadError ? (
        <StateNotice
          kind="error"
          message={t('loadFailed')}
          action={{ label: t('retry'), onAction: () => void load() }}
        />
      ) : null}
      {!loading && !loadError && page?.items.length === 0 ? (
        <StateNotice kind="empty" message={t('empty')} />
      ) : null}
      {!loading && !loadError && page?.items.length ? (
        <ul className={panelStyles.rows}>
          {page.items.map((assignment) => (
            <AssignmentRow
              key={assignment.id}
              assignment={assignment}
              companyId={companyId}
              onChanged={load}
            />
          ))}
        </ul>
      ) : null}

      <p className={panelStyles.note}>{t('informationalOnly')}</p>
    </PanelCard>
  )
}
