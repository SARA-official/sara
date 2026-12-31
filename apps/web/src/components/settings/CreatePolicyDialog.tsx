'use client'

import { useState } from 'react'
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

interface CreatePolicyDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreate: (policy: {
    name: string
    description: string
    allowed_tools: string[]
  }) => Promise<void>
}

export function CreatePolicyDialog({ open, onOpenChange, onCreate }: CreatePolicyDialogProps) {
  const [formData, setFormData] = useState({
    name: '',
    description: '',
  })
  const [selectedTools, setSelectedTools] = useState<string[]>([])
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleClose = () => {
    if (!isSaving) {
      onOpenChange(false)
      // Reset form on close
      setFormData({
        name: '',
        description: '',
      })
      setSelectedTools([])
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
      await onCreate({
        name: formData.name,
        description: formData.description,
        allowed_tools: selectedTools,
      })
      handleClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create policy')
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : handleClose())}>
      <DialogContent
        width="wide"
        title="Create New Policy"
        description="Create a security policy that controls what tools and data AI employees can access."
        closeLabel="Close"
      >
        {/* The button answers an empty name with the message of the page, not with the browser bubble. */}
        <form noValidate onSubmit={handleSubmit} className={styles.form}>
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
            <Button variant="secondary" onClick={handleClose} disabled={isSaving}>
              Cancel
            </Button>
            <Button type="submit" loading={isSaving}>
              Create Policy
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
