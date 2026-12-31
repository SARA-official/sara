'use client'

import { useState, useEffect } from 'react'
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  Field,
  Input,
  Textarea,
} from '@/design-system'

import styles from './Policies.module.css'
import { PolicyToolPicker } from './PolicyToolPicker'

interface Policy {
  id: string
  name: string
  description: string | null
  allowed_tools: string[]
  data_scope: {
    projects: string[]
    companies: string[]
    contacts: string[]
  }
  approval_rules: Record<string, any>
  rate_limits: Record<string, number>
}

interface EditPolicyDialogProps {
  policy: Policy
  open: boolean
  onOpenChange: (open: boolean) => void
  onSave: (id: string, updates: Partial<Policy>) => Promise<void>
}

export function EditPolicyDialog({ policy, open, onOpenChange, onSave }: EditPolicyDialogProps) {
  const [formData, setFormData] = useState({
    name: policy.name,
    description: policy.description || '',
  })
  const [selectedTools, setSelectedTools] = useState<string[]>(policy.allowed_tools || [])
  const [isSaving, setIsSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (policy) {
      setFormData({
        name: policy.name,
        description: policy.description || '',
      })
      setSelectedTools(policy.allowed_tools || [])
      setSaved(false)
      setError(null)
    }
  }, [policy])

  const handleClose = () => {
    if (!isSaving) {
      onOpenChange(false)
      setError(null)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    if (!formData.name.trim()) {
      setError('Name is required')
      return
    }

    setIsSaving(true)
    setError(null)

    try {
      await onSave(policy.id, {
        name: formData.name,
        description: formData.description,
        allowed_tools: selectedTools,
      })

      console.log('[EditPolicyDialog] Save successful, showing success feedback')
      // Show success state
      setSaved(true)

      // Close dialog after brief delay to show success
      setTimeout(() => {
        console.log('[EditPolicyDialog] Closing dialog after success')
        onOpenChange(false)
      }, 1500)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save policy')
      setSaved(false)
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : handleClose())}>
      <DialogContent
        width="wide"
        title="Edit Policy"
        description="Modify the security policy settings."
        closeLabel="Close"
      >
        <form onSubmit={handleSubmit} className={styles.form}>
          <Field label="Name *">
            <Input
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              placeholder="e.g., Read-Only Researcher"
              required
            />
          </Field>
          <Field label="Description">
            <Textarea
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              placeholder="Describe what this policy allows..."
              autoGrow
              rows={3}
            />
          </Field>
          <PolicyToolPicker selected={selectedTools} onChange={setSelectedTools} />
          {error ? (
            <Alert tone="danger" density="compact" icon="status.danger" title={error} />
          ) : null}
          <DialogFooter>
            <Button variant="secondary" onClick={handleClose} disabled={isSaving || saved}>
              Cancel
            </Button>
            <Button
              type="submit"
              loading={isSaving}
              disabled={saved}
              leadingIcon={saved ? 'action.approve' : undefined}
              tone={saved ? 'success' : undefined}
            >
              {saved ? 'Saved' : 'Save Changes'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
