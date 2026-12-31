'use client'

import { useState, useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'
import styles from './employees.module.css'
import { authFetch } from '@/lib/auth-utils'

// Valid roles from database constraint
const VALID_ROLES = [
  { value: 'executive', label: 'Executive', description: 'Reviews and approves decisions' },
  { value: 'planner', label: 'Planner', description: 'Creates plans and strategies' },
  { value: 'communicator', label: 'Communicator', description: 'Writes reports and communicates' },
  { value: 'project', label: 'Project Manager', description: 'Manages projects and tasks' },
]

export interface Agent {
  id: string
  name: string
  status: 'active' | 'disabled' | 'archived'
  role: string
  policy_id: string | null
  default_role_id: string | null
  avatar_url?: string | null
  department?: string | null
  policy?: {
    id: string
    name: string
    description?: string
  } | null
}

interface EmployeeUpsertModalProps {
  mode: 'create' | 'edit'
  open: boolean
  onOpenChange: (open: boolean) => void
  agent?: Agent // Required for edit mode
  onCreate?: (agent: {
    name: string
    role: string
    status: 'active' | 'disabled' | 'archived'
    policy_id?: string
    department?: string
  }) => Promise<{ id: string } | undefined>
  onUpdate?: (id: string, updates: Partial<Agent>) => Promise<void>
  // Track where the modal was opened from for post-create redirect
  source?: 'employees' | 'settings' | 'detail'
}

export function EmployeeUpsertModal({
  mode,
  open,
  onOpenChange,
  agent,
  onCreate,
  onUpdate,
  source = 'settings',
}: EmployeeUpsertModalProps) {
  const ta = useTranslations('common.actions')
  const router = useRouter()
  const isEditMode = mode === 'edit'

  const [formData, setFormData] = useState<{
    name: string
    role: string
    status: 'active' | 'disabled' | 'archived'
    policy_id: string
    department: string
  }>({
    name: '',
    role: 'planner',
    status: 'active',
    policy_id: '',
    department: '',
  })
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [duplicateNameError, setDuplicateNameError] = useState<string | null>(null)

  // Fetch policies for dropdown
  const { data: policies } = useQuery({
    queryKey: ['policies'],
    queryFn: async () => {
      const res = await authFetch('/api/policies')
      if (!res.ok) throw new Error('Failed to fetch policies')
      return res.json()
    },
  })

  // Fetch existing agents for duplicate name validation
  const { data: existingAgents } = useQuery({
    queryKey: ['agents'],
    queryFn: async () => {
      const res = await authFetch('/api/agents')
      if (!res.ok) throw new Error('Failed to fetch agents')
      return res.json()
    },
    enabled: mode === 'create', // Only needed for create mode
  })

  // Initialize form data when agent changes (edit mode) or mode changes
  useEffect(() => {
    if (isEditMode && agent) {
      setFormData({
        name: agent.name,
        status: agent.status,
        role: agent.role,
        policy_id: agent.policy_id || '',
        department: agent.department || '',
      })
    } else if (!isEditMode) {
      // Reset to defaults for create mode
      setFormData({
        name: '',
        role: 'planner',
        status: 'active',
        policy_id: '',
        department: '',
      })
    }
  }, [isEditMode, agent, mode])

  const handleClose = () => {
    if (!isSaving) {
      onOpenChange(false)
      // Reset form state after close animation
      setTimeout(() => {
        setError(null)
        setDuplicateNameError(null)
        if (!isEditMode) {
          setFormData({
            name: '',
            role: 'planner',
            status: 'active',
            policy_id: '',
            department: '',
          })
        }
      }, 200)
    }
  }

  // Client-side duplicate name validation
  useEffect(() => {
    if (mode === 'create' && formData.name.trim() && existingAgents) {
      const duplicate = existingAgents.find(
        (a: Agent) => a.name.toLowerCase() === formData.name.trim().toLowerCase()
      )
      if (duplicate) {
        setDuplicateNameError(`An agent with the name "${formData.name}" already exists`)
      } else {
        setDuplicateNameError(null)
      }
    } else {
      setDuplicateNameError(null)
    }
  }, [formData.name, existingAgents, mode])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    // Validation
    if (!formData.name.trim()) {
      setError('Name is required')
      return
    }

    if (!formData.role) {
      setError('Role is required')
      return
    }

    if (duplicateNameError) {
      setError(duplicateNameError)
      return
    }

    setIsSaving(true)
    setError(null)

    try {
      if (isEditMode && agent && onUpdate) {
        // Edit mode
        await onUpdate(agent.id, {
          name: formData.name,
          role: formData.role,
          status: formData.status,
          policy_id: formData.policy_id || null,
          department: formData.department.trim() || null,
        })
      } else if (!isEditMode && onCreate) {
        // Create mode
        const result = await onCreate({
          name: formData.name,
          role: formData.role,
          status: formData.status,
          policy_id: formData.policy_id || undefined,
          department: formData.department.trim() || undefined,
        })

        // Post-create redirect logic
        // If created from /employees directory, redirect to detail page
        if (source === 'employees' && result?.id) {
          // Navigate to the new employee detail page
          router.push(`/employees/${result.id}`)
        }
        // If created from settings or detail, stay on current page
      }

      onOpenChange(false)

      // Reset form after successful submission
      setTimeout(() => {
        if (!isEditMode) {
          setFormData({
            name: '',
            role: 'planner',
            status: 'active',
            policy_id: '',
            department: '',
          })
        }
        setError(null)
        setDuplicateNameError(null)
      }, 200)
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isEditMode
            ? 'Failed to save agent'
            : 'Failed to create agent'
      )
    } finally {
      setIsSaving(false)
    }
  }

  const modalTitle = isEditMode ? 'Edit AI Employee' : 'Create New AI Employee'
  const modalDescription = isEditMode
    ? 'Modify the properties and settings for this AI employee.'
    : 'Create a new AI employee with a specific role and responsibilities.'

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) handleClose()
      }}
    >
      <DialogContent title={modalTitle} description={modalDescription} closeLabel={ta('close')}>
        <form onSubmit={handleSubmit} className="grid gap-4" noValidate>
          <Field
            label="Name"
            required
            requiredText={ta('required')}
            error={duplicateNameError ?? undefined}
          >
            <Input
              id="name"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              placeholder="e.g., Sample Planner A, Marketing Writer"
            />
          </Field>

          <div className="grid gap-1">
            <Label htmlFor="role" required requiredText={ta('required')}>
              Role
            </Label>
            <Select
              value={formData.role}
              onValueChange={(role) => setFormData({ ...formData, role })}
            >
              <SelectTrigger fill id="role">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {VALID_ROLES.map((role) => (
                  <SelectItem key={role.value} value={role.value}>
                    {role.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className={styles.quiet}>
              {VALID_ROLES.find((r) => r.value === formData.role)?.description}
            </p>
          </div>

          <div className="grid gap-1">
            <Label htmlFor="status">Status</Label>
            <Select
              value={formData.status}
              onValueChange={(status) => setFormData({ ...formData, status: status as any })}
            >
              <SelectTrigger fill id="status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="disabled">Disabled</SelectItem>
                <SelectItem value="archived">Archived</SelectItem>
              </SelectContent>
            </Select>
            <p className={styles.quiet}>Disabled agents cannot perform actions</p>
          </div>

          <Field label="Department (Optional)">
            <Input
              id="department"
              value={formData.department}
              onChange={(e) => setFormData({ ...formData, department: e.target.value })}
              placeholder="e.g., Marketing, Sales, Operations"
            />
          </Field>

          <div className="grid gap-1">
            <Label htmlFor="policy_id">Policy (Optional)</Label>
            <Select
              value={formData.policy_id || '__default__'}
              onValueChange={(policy) =>
                setFormData({ ...formData, policy_id: policy === '__default__' ? '' : policy })
              }
            >
              <SelectTrigger fill id="policy_id">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__default__">Default policy</SelectItem>
                {policies?.map((policy: any) => (
                  <SelectItem key={policy.id} value={policy.id}>
                    {policy.name} - {policy.description || 'No description'}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className={styles.quiet}>Controls what tools and data this agent can access</p>
          </div>

          {error && !duplicateNameError ? (
            <Alert tone="danger" icon="status.error" description={error} />
          ) : null}

          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={handleClose} disabled={isSaving}>
              Cancel
            </Button>
            <Button type="submit" size="sm" loading={isSaving} disabled={!!duplicateNameError}>
              {isEditMode ? 'Save Changes' : 'Create Agent'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
