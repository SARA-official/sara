'use client'

import { useState, useEffect, type ReactElement } from 'react'
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTrigger,
  Field,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@/design-system'
import { ContactCombobox } from '@/components/contacts/ContactCombobox'
import { NO_TASK_BOARD_VALUE, TaskBoardCombobox } from './TaskBoardCombobox'
import type { CreateTaskInput, Task } from '@/lib/api/tasks'
import { createTask, getTenantId } from '@/lib/api/tasks'
import styles from './CreateTaskDialog.module.css'

interface CreateTaskDialogProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onCreate?: (newTask: Task) => void
  trigger?: React.ReactNode
  defaultStatus?: Task['status']
  defaultInitiativeId?: string | null
  defaultHatId?: string | null
}

const STATUS_OPTIONS = [
  { value: 'backlog', label: 'Backlog' },
  { value: 'todo', label: 'To Do' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'review', label: 'Review' },
  { value: 'done', label: 'Done' },
]

const PRIORITY_OPTIONS = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'urgent', label: 'Urgent' },
]

export function CreateTaskDialog({
  open: controlledOpen,
  onOpenChange,
  onCreate,
  trigger,
  defaultStatus = 'todo',
  defaultInitiativeId = null,
  defaultHatId = null,
}: CreateTaskDialogProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [formData, setFormData] = useState<{
    title: string
    description: string
    status: Task['status']
    priority: Task['priority']
    due_date: string | null
    contactId: string | null
    board_id: string | null
    ai_assignment_mode: 'explicit' | 'team_queue'
    ai_routing_keys: string
  }>({
    title: '',
    description: '',
    status: 'todo',
    priority: 'medium',
    due_date: null,
    contactId: null,
    board_id: null,
    ai_assignment_mode: 'explicit',
    ai_routing_keys: '',
  })
  const [isSaving, setIsSaving] = useState(false)
  /* Stays beside the form until the next attempt, with everything typed still in the fields. */
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  // Controlled or uncontrolled mode
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen
  const setOpen = (open: boolean) => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(open)
    }
    onOpenChange?.(open)
  }

  // Reset form when dialog opens
  useEffect(() => {
    if (isOpen) {
      setFormData({
        title: '',
        description: '',
        status: defaultStatus,
        priority: 'medium',
        due_date: null,
        contactId: null,
        board_id: null,
        ai_assignment_mode: 'explicit',
        ai_routing_keys: '',
      })
      setError(null)
      setFieldErrors({})
    }
  }, [isOpen, defaultStatus])

  const handleClose = () => {
    if (!isSaving) {
      setOpen(false)
    }
  }

  const handleCreate = async () => {
    // Validate
    const errors: Record<string, string> = {}

    if (!formData.title.trim()) {
      errors.title = 'Title is required'
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors)
      return
    }

    setIsSaving(true)
    setError(null)
    setFieldErrors({})

    try {
      const tenantId = await getTenantId()
      if (!tenantId) {
        throw new Error('No tenant found')
      }

      // Build create data, only including fields that have values
      const createData: CreateTaskInput = {
        tenant_id: tenantId,
        title: formData.title.trim(),
        status: formData.status,
        priority: formData.priority,
        ai_assignment_mode: formData.ai_assignment_mode,
      }

      if (formData.ai_assignment_mode === 'team_queue') {
        createData.ai_routing_keys = formData.ai_routing_keys
          .split(',')
          .map((key) => key.trim())
          .filter(Boolean)
      }

      // Only include optional fields if they have values
      if (formData.description?.trim()) {
        createData.description = formData.description.trim()
      }
      if (formData.due_date) {
        createData.due_date = new Date(formData.due_date).toISOString()
      }
      if (formData.contactId) {
        createData.contact_id = formData.contactId
      }
      if (formData.board_id) {
        createData.board_id = formData.board_id
      }
      if (defaultInitiativeId) {
        createData.initiative_id = defaultInitiativeId
      }
      if (defaultHatId) {
        createData.hat_id = defaultHatId
      }

      const newTask = await createTask(createData)
      onCreate?.(newTask)
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create task')
    } finally {
      setIsSaving(false)
    }
  }

  const clearFieldError = (field: string) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => {
        const newErrors = { ...prev }
        delete newErrors[field]
        return newErrors
      })
    }
  }

  const defaultTrigger = (
    <Button leadingIcon="action.create" size="sm">
      New Task
    </Button>
  )

  return (
    <Dialog open={isOpen} onOpenChange={setOpen}>
      <DialogTrigger asChild>{(trigger || defaultTrigger) as ReactElement}</DialogTrigger>
      <DialogContent closeLabel="Close" title="Create New Task">
        <div className={styles.form}>
          <Field error={fieldErrors.title} label="Title" required requiredText="required">
            <Input
              id="create-title"
              value={formData.title}
              onChange={(e) => {
                setFormData({ ...formData, title: e.target.value })
                clearFieldError('title')
              }}
              placeholder="Task title..."
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  handleCreate()
                }
              }}
              autoFocus
              disabled={isSaving}
            />
          </Field>

          <Field label="Description">
            <Textarea
              id="create-description"
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              placeholder="Task description..."
              rows={4}
              disabled={isSaving}
            />
          </Field>

          <div className={styles.pair}>
            <div className={styles.field}>
              <Label htmlFor="create-status">Status</Label>
              <Select
                value={formData.status}
                onValueChange={(value) =>
                  setFormData({
                    ...formData,
                    status: value as Task['status'],
                  })
                }
                disabled={isSaving}
              >
                <SelectTrigger fill id="create-status">
                  <SelectValue placeholder="Select status" />
                </SelectTrigger>
                <SelectContent>
                  {STATUS_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className={styles.field}>
              <Label htmlFor="create-priority">Priority</Label>
              <Select
                value={formData.priority}
                onValueChange={(value) =>
                  setFormData({
                    ...formData,
                    priority: value as Task['priority'],
                  })
                }
                disabled={isSaving}
              >
                <SelectTrigger fill id="create-priority">
                  <SelectValue placeholder="Select priority" />
                </SelectTrigger>
                <SelectContent>
                  {PRIORITY_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className={styles.field}>
            <Label htmlFor="create-ai-assignment-mode">AI assignment</Label>
            <Select
              value={formData.ai_assignment_mode}
              onValueChange={(value) =>
                setFormData({
                  ...formData,
                  ai_assignment_mode: value as 'explicit' | 'team_queue',
                  ai_routing_keys: value === 'explicit' ? '' : formData.ai_routing_keys,
                })
              }
              disabled={isSaving}
            >
              <SelectTrigger fill id="create-ai-assignment-mode">
                <SelectValue placeholder="Select assignment mode" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="explicit">Explicit assignment</SelectItem>
                <SelectItem value="team_queue">Publish to active team queue</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {formData.ai_assignment_mode === 'team_queue' && (
            <Field
              description="The server uses your tenant’s active team. Leave empty for any active member of that team."
              label="Routing keys (optional)"
            >
              <Input
                id="create-ai-routing-keys"
                value={formData.ai_routing_keys}
                onChange={(event) =>
                  setFormData({ ...formData, ai_routing_keys: event.target.value })
                }
                placeholder="research, writing"
                disabled={isSaving}
              />
            </Field>
          )}

          <Field label="Due Date">
            <Input
              id="create-due_date"
              type="date"
              value={formData.due_date || ''}
              onChange={(e) =>
                setFormData({
                  ...formData,
                  due_date: e.target.value || null,
                })
              }
              disabled={isSaving}
            />
          </Field>

          <div className={styles.field}>
            <Label>Assignee</Label>
            <ContactCombobox
              value={formData.contactId || ''}
              onChange={(value) => setFormData({ ...formData, contactId: value || null })}
              placeholder="Select a contact (optional)..."
              disabled={isSaving}
            />
          </div>

          <Field label="Board">
            <TaskBoardCombobox
              id="create-board"
              value={formData.board_id || NO_TASK_BOARD_VALUE}
              onChange={(value) =>
                setFormData({
                  ...formData,
                  board_id: value === NO_TASK_BOARD_VALUE ? null : value || null,
                })
              }
              placeholder="Select a board (optional)..."
              disabled={isSaving}
            />
          </Field>

          {error ? <Alert icon="status.error" title={error} tone="danger" /> : null}
        </div>

        <DialogFooter>
          <Button disabled={isSaving} onClick={handleClose} type="button" variant="ghost">
            Cancel
          </Button>
          <Button loading={isSaving} onClick={handleCreate} type="button">
            Create Task
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
