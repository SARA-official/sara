/**
 * Prompts Queries
 *
 * React Query hooks for fetching and mutating system prompts and AI modes.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getAuthHeaders } from './auth-utils'
import { getApiBaseUrl } from './api-config'

// Types
export interface SystemPrompt {
  id: string
  profile_id: string | null
  content: string
  version: number
  is_active: boolean
  created_at: string
  created_by: string | null
}

export interface AIMode {
  id: string
  profile_id: string | null
  key: string
  label: string
  content: string | null
  sort_order: number
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface PromptProfile {
  id: string
  name: string
  created_at: string
  updated_at: string
}

function getPromptsApiBase(): string {
  return `${getApiBaseUrl()}/api/prompts`
}

// Helper function for authenticated fetch requests
async function authenticatedFetch(url: string, options: RequestInit = {}) {
  const headers = await getAuthHeaders()
  return fetch(url, {
    ...options,
    headers: {
      ...headers,
      ...options.headers,
      'Content-Type': 'application/json',
    },
  })
}

// ============================================================================
// System Prompts
// ============================================================================

/**
 * Get active system prompt
 */
export function useSystemPrompt() {
  return useQuery({
    queryKey: ['prompts', 'system'],
    queryFn: async () => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/system`)
      if (!response.ok) {
        throw new Error('Failed to fetch system prompt')
      }
      const data = await response.json()
      return data.data as SystemPrompt
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
  })
}

/**
 * Get all system prompts
 */
export function useSystemPrompts() {
  return useQuery({
    queryKey: ['prompts', 'system', 'all'],
    queryFn: async () => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/system/all`)
      if (!response.ok) {
        throw new Error('Failed to fetch system prompts')
      }
      const data = await response.json()
      return data.data as SystemPrompt[]
    },
  })
}

/**
 * Update system prompt
 */
export function useUpdateSystemPrompt() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, content }: { id: string; content: string }) => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/system/${id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content }),
      })

      if (!response.ok) {
        throw new Error('Failed to update system prompt')
      }

      const data = await response.json()
      return data.data as SystemPrompt
    },
    onSuccess: () => {
      // Invalidate and refetch system prompts
      queryClient.invalidateQueries({ queryKey: ['prompts', 'system'] })
      queryClient.invalidateQueries({ queryKey: ['prompts', 'system', 'all'] })
    },
  })
}

/**
 * Create new system prompt version
 */
export function useCreateSystemPrompt() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (content: string) => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/system`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content }),
      })

      if (!response.ok) {
        throw new Error('Failed to create system prompt')
      }

      const data = await response.json()
      return data.data as SystemPrompt
    },
    onSuccess: () => {
      // Invalidate and refetch system prompts
      queryClient.invalidateQueries({ queryKey: ['prompts', 'system'] })
      queryClient.invalidateQueries({ queryKey: ['prompts', 'system', 'all'] })
    },
  })
}

/**
 * Activate system prompt version
 */
export function useActivateSystemPrompt() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/system/${id}/activate`, {
        method: 'PUT',
      })

      if (!response.ok) {
        throw new Error('Failed to activate system prompt')
      }

      const data = await response.json()
      return data.data as SystemPrompt
    },
    onSuccess: () => {
      // Invalidate and refetch system prompts
      queryClient.invalidateQueries({ queryKey: ['prompts', 'system'] })
      queryClient.invalidateQueries({ queryKey: ['prompts', 'system', 'all'] })
    },
  })
}

/**
 * Delete system prompt
 */
export function useDeleteSystemPrompt() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/system/${id}`, {
        method: 'DELETE',
      })

      if (!response.ok) {
        throw new Error('Failed to delete system prompt')
      }

      return id
    },
    onSuccess: () => {
      // Invalidate and refetch system prompts
      queryClient.invalidateQueries({ queryKey: ['prompts', 'system', 'all'] })
    },
  })
}

// ============================================================================
// AI Modes
// ============================================================================

/**
 * Get all AI modes
 */
export function useAIModes() {
  return useQuery({
    queryKey: ['prompts', 'modes'],
    queryFn: async () => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/modes`)
      if (!response.ok) {
        throw new Error('Failed to fetch AI modes')
      }
      const data = await response.json()
      return data.data as AIMode[]
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
  })
}

/**
 * Get single AI mode
 */
export function useAIMode(id: string) {
  return useQuery({
    queryKey: ['prompts', 'modes', id],
    queryFn: async () => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/modes/${id}`)
      if (!response.ok) {
        throw new Error('Failed to fetch AI mode')
      }
      const data = await response.json()
      return data.data as AIMode
    },
    enabled: !!id,
  })
}

/**
 * Create new AI mode
 */
export function useCreateMode() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: {
      key: string
      label: string
      content?: string
      sort_order?: number
    }) => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/modes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(data),
      })

      if (!response.ok) {
        const error = await response.json()
        throw new Error(error.error || 'Failed to create AI mode')
      }

      const resData = await response.json()
      return resData.data as AIMode
    },
    onSuccess: () => {
      // Invalidate and refetch AI modes
      queryClient.invalidateQueries({ queryKey: ['prompts', 'modes'] })
    },
  })
}

/**
 * Update AI mode
 */
export function useUpdateMode() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, data }: { id: string; data: Partial<AIMode> }) => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/modes/${id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(data),
      })

      if (!response.ok) {
        throw new Error('Failed to update AI mode')
      }

      const resData = await response.json()
      return resData.data as AIMode
    },
    onSuccess: (data) => {
      // Invalidate and refetch AI modes
      queryClient.invalidateQueries({ queryKey: ['prompts', 'modes'] })
      queryClient.invalidateQueries({ queryKey: ['prompts', 'modes', data.id] })
    },
  })
}

/**
 * Delete AI mode (soft delete)
 */
export function useDeleteMode() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/modes/${id}`, {
        method: 'DELETE',
      })

      if (!response.ok) {
        throw new Error('Failed to delete AI mode')
      }

      return id
    },
    onSuccess: () => {
      // Invalidate and refetch AI modes
      queryClient.invalidateQueries({ queryKey: ['prompts', 'modes'] })
    },
  })
}

// ============================================================================
// Prompt Profiles (for future use)
// ============================================================================

/**
 * Get all prompt profiles
 */
export function usePromptProfiles() {
  return useQuery({
    queryKey: ['prompts', 'profiles'],
    queryFn: async () => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/profiles`)
      if (!response.ok) {
        throw new Error('Failed to fetch prompt profiles')
      }
      const data = await response.json()
      return data.data as PromptProfile[]
    },
  })
}

/**
 * Create prompt profile
 */
export function useCreateProfile() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (name: string) => {
      const response = await authenticatedFetch(`${getPromptsApiBase()}/profiles`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name }),
      })

      if (!response.ok) {
        throw new Error('Failed to create prompt profile')
      }

      const data = await response.json()
      return data.data as PromptProfile
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['prompts', 'profiles'] })
    },
  })
}
