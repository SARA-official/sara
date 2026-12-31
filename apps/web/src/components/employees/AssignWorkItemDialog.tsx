/**
 * AssignWorkItemDialog Component
 *
 * Dialog for creating and assigning a new work item to an agent
 */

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
  Textarea,
} from '@/design-system'
import { createWorkItem, CreateWorkItemInput } from '@/lib/api/work-items'

interface AssignWorkItemDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentId?: string
  onRefresh?: () => void
}

export function AssignWorkItemDialog({
  open,
  onOpenChange,
  agentId: defaultAgentId,
  onRefresh,
}: AssignWorkItemDialogProps) {
  const ta = useTranslations('common.actions')
  const [projectId, setProjectId] = useState('')
  const [assignedAgentId, setAssignedAgentId] = useState(defaultAgentId || '')
  const [sourceThreadId, setSourceThreadId] = useState('')
  const [requiredSkills, setRequiredSkills] = useState('')
  const [requiredTools, setRequiredTools] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setLoading(true)

    try {
      const input: CreateWorkItemInput = {
        project_id: projectId,
        assigned_agent_id: assignedAgentId,
        source_thread_id: sourceThreadId || undefined,
        required_skills: requiredSkills
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        required_tools: requiredTools
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
      }

      await createWorkItem(input)
      onRefresh?.()
      onOpenChange(false)

      // Reset form
      setProjectId('')
      setAssignedAgentId(defaultAgentId || '')
      setSourceThreadId('')
      setRequiredSkills('')
      setRequiredTools('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create work item')
    } finally {
      setLoading(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Assign work item"
        description="Create a new work item and assign it to an AI agent"
        closeLabel={ta('close')}
      >
        <form onSubmit={handleSubmit} className="grid gap-4">
          <Field label="Project ID" required requiredText={ta('required')}>
            <Input
              id="projectId"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              placeholder="Enter project ID"
            />
          </Field>

          <Field label="Agent ID" required requiredText={ta('required')}>
            <Input
              id="agentId"
              value={assignedAgentId}
              onChange={(e) => setAssignedAgentId(e.target.value)}
              placeholder="Enter agent ID"
            />
          </Field>

          <Field label="Source Thread ID (optional)">
            <Input
              id="sourceThreadId"
              value={sourceThreadId}
              onChange={(e) => setSourceThreadId(e.target.value)}
              placeholder="Enter source thread ID"
            />
          </Field>

          <Field label="Required Skills (comma-separated)">
            <Textarea
              id="requiredSkills"
              value={requiredSkills}
              onChange={(e) => setRequiredSkills(e.target.value)}
              placeholder="e.g. research, analysis, writing"
              rows={2}
            />
          </Field>

          <Field label="Required Tools (comma-separated)">
            <Textarea
              id="requiredTools"
              value={requiredTools}
              onChange={(e) => setRequiredTools(e.target.value)}
              placeholder="e.g. search, calculator, code_executor"
              rows={2}
            />
          </Field>

          {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}

          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={loading}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" loading={loading}>
              Assign Work Item
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
