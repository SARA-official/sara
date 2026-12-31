'use client'

import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'

import type { Hat, HatColor } from '@/types/hats'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import {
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
  Textarea,
} from '@/design-system'
import { HatSwatch } from './HatSwatch'
import { getCurrentTenantId } from '@/lib/api/current-tenant'

interface AddHatDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSuccess?: () => void
  editHat?: Hat | null
}

const COLORS: { value: HatColor; label: string }[] = [
  { value: 'blue', label: 'Blue' },
  { value: 'red', label: 'Red' },
  { value: 'green', label: 'Green' },
  { value: 'yellow', label: 'Yellow' },
  { value: 'purple', label: 'Purple' },
  { value: 'pink', label: 'Pink' },
  { value: 'gray', label: 'Gray' },
  { value: 'orange', label: 'Orange' },
  { value: 'cyan', label: 'Cyan' },
  { value: 'indigo', label: 'Indigo' },
]

const ICONS = [
  'Briefcase',
  'User',
  'Building',
  'Star',
  'Zap',
  'Coffee',
  'Heart',
  'Settings',
  'Home',
  'Tool',
  'Rocket',
  'Anchor',
  'Award',
  'Badge',
  'Bank',
  'Book',
  'Brain',
  'Brush',
  'Calendar',
  'Camera',
  'Clock',
  'Cloud',
  'Code',
  'Crown',
] as const

export function AddHatDialog({ open, onOpenChange, onSuccess, editHat }: AddHatDialogProps) {
  const ta = useTranslations('common.actions')
  const router = useRouter()
  const [isLoading, setIsLoading] = useState(false)
  const [formData, setFormData] = useState({
    name: '',
    description: '',
    color: 'blue' as HatColor,
    icon: 'Briefcase',
  })

  // Reset form when dialog opens/closes or editHat changes
  useEffect(() => {
    if (editHat) {
      setFormData({
        name: editHat.name,
        description: editHat.description || '',
        color: editHat.color as HatColor,
        icon: editHat.icon,
      })
    } else {
      setFormData({
        name: '',
        description: '',
        color: 'blue',
        icon: 'Briefcase',
      })
    }
  }, [editHat, open])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setIsLoading(true)

    try {
      const headers = await getAuthHeaders()

      const tenantId = await getCurrentTenantId()
      if (!tenantId) {
        throw new Error('No current tenant found')
      }

      const url = editHat
        ? `${getApiBaseUrl()}/api/hats/${editHat.id}`
        : `${getApiBaseUrl()}/api/hats`

      const method = editHat ? 'PATCH' : 'POST'

      const payload = {
        ...(editHat ? {} : { tenant_id: tenantId }),
        name: formData.name,
        description: formData.description || null,
        color: formData.color,
        icon: formData.icon,
        sort_order: editHat?.sort_order ?? 0,
      }

      const response = await fetch(url, {
        method,
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })

      if (!response.ok) {
        const error = await response.json()
        throw new Error(error.error?.message || `Failed to ${editHat ? 'update' : 'create'} hat`)
      }

      // Reset form and close dialog
      setFormData({ name: '', description: '', color: 'blue', icon: 'Briefcase' })
      onOpenChange(false)

      // Trigger success callback
      if (onSuccess) {
        onSuccess()
      }

      // Refresh the page to show updated hats
      router.refresh()
    } catch (error) {
      console.error('Error saving hat:', error)
      alert(
        error instanceof Error
          ? error.message
          : `Failed to ${editHat ? 'update' : 'create'} hat. Please try again.`
      )
    } finally {
      setIsLoading(false)
    }
  }

  const handleInputChange = (field: string, value: string) => {
    setFormData((prev) => ({ ...prev, [field]: value }))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={editHat ? 'Edit Hat' : 'Add New Hat'}
        description={
          editHat
            ? 'Update the details for this hat.'
            : 'Create a new hat to organize your work (e.g., CEO, Consultant, Investor).'
        }
        closeLabel={ta('close')}
      >
        <form onSubmit={handleSubmit}>
          <div className="grid gap-4">
            {/* Hat Name */}
            <Field label="Hat Name" required requiredText={ta('required')}>
              <Input
                id="name"
                placeholder="CEO @ TechCorp"
                value={formData.name}
                onChange={(e) => handleInputChange('name', e.target.value)}
                disabled={isLoading}
              />
            </Field>

            {/* Description */}
            <Field label="Description">
              <Textarea
                id="description"
                placeholder="Strategic oversight and board relations"
                value={formData.description}
                onChange={(e) => handleInputChange('description', e.target.value)}
                disabled={isLoading}
                rows={3}
              />
            </Field>

            {/* Color */}
            <div className="grid gap-1">
              <Label htmlFor="color">Color</Label>
              <Select
                value={formData.color}
                onValueChange={(value) => handleInputChange('color', value)}
                disabled={isLoading}
              >
                <SelectTrigger fill id="color">
                  <SelectValue placeholder="Select a color" />
                </SelectTrigger>
                <SelectContent>
                  {COLORS.map((color) => (
                    <SelectItem key={color.value} value={color.value}>
                      <div className="flex items-center gap-2">
                        <HatSwatch color={color.value} size="md" />
                        {color.label}
                      </div>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Icon */}
            <div className="grid gap-1">
              <Label htmlFor="icon">Icon</Label>
              <Select
                value={formData.icon}
                onValueChange={(value) => handleInputChange('icon', value)}
                disabled={isLoading}
              >
                <SelectTrigger fill id="icon">
                  <SelectValue placeholder="Select an icon" />
                </SelectTrigger>
                <SelectContent>
                  {ICONS.map((icon) => (
                    <SelectItem key={icon} value={icon}>
                      <div className="flex items-center gap-2">
                        <span className="capitalize">{icon}</span>
                      </div>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={isLoading}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" loading={isLoading} disabled={!formData.name}>
              {editHat ? 'Update Hat' : 'Add Hat'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
