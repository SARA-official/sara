'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'
import { createTask } from '@/lib/api/tasks'
import styles from './detail-panels.module.css'

/** A Select item cannot carry an empty value; this one stands for "no project". */
const COMPANY_ONLY = 'company'

interface CompanyWorkCreateDialogProps {
  companyId: string
  companyName: string
  projects: Array<{ id: string; name: string }>
  onClose: () => void
  onCreated: () => void
}

export function CompanyWorkCreateDialog({
  companyId,
  companyName,
  projects,
  onClose,
  onCreated,
}: CompanyWorkCreateDialogProps) {
  const t = useTranslations('crm.companiesWorkspace')
  const tIndex = useTranslations('crm.companiesIndex')
  const [title, setTitle] = useState('')
  const [projectId, setProjectId] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) return
    setSaving(true)
    setError(null)
    try {
      await createTask({
        title: trimmed,
        company_id: companyId,
        project_id: projectId || undefined,
      })
      onCreated()
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('work.createError'))
      setSaving(false)
    }
  }

  // A click beside the dialog or Escape must not throw away what was typed; Cancel and the X still close.
  const keepTypedText = (event: Event) => {
    if (title.trim()) event.preventDefault()
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent
        title={t('work.createTitle', { company: companyName })}
        closeLabel={tIndex('close')}
        onInteractOutside={keepTypedText}
        onEscapeKeyDown={keepTypedText}
      >
        <form className={styles.dialogForm} onSubmit={submit}>
          <Field label={t('work.task')}>
            <Input
              id="company-work-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              autoFocus
            />
          </Field>
          <Select
            value={projectId || COMPANY_ONLY}
            onValueChange={(value) => setProjectId(value === COMPANY_ONLY ? '' : value)}
          >
            <Field label={t('work.project')}>
              <SelectTrigger id="company-work-project" fill>
                <SelectValue />
              </SelectTrigger>
            </Field>
            <SelectContent>
              <SelectItem value={COMPANY_ONLY}>{t('work.companyOnly')}</SelectItem>
              {projects.map((project) => (
                <SelectItem value={project.id} key={project.id}>
                  {project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {error ? <Alert tone="danger" density="compact" description={error} /> : null}
          <DialogFooter>
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              {t('actions.cancel')}
            </Button>
            <Button type="submit" loading={saving} disabled={!title.trim()}>
              {t('work.addTask')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
