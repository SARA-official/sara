/**
 * Forum Queries
 *
 * React Query hooks for forum data fetching and mutations
 */

'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getAuthHeaders } from './auth-utils'
import { getApiBaseUrl } from './api-config'
import type {
  ForumThread,
  ForumThreadWithPosts,
  ForumPost,
  PaginatedThreads,
  PaginatedPosts,
  TargetReactions,
  CreateThreadInput,
  UpdateThreadInput,
  CreatePostInput,
  UpdatePostInput,
  ToggleReactionInput,
  ThreadListParams,
  PostListParams,
  ForumStats,
} from './forum-types'

// Fetch wrapper
async function fetcher<T>(url: string, options?: RequestInit): Promise<T> {
  const headers = await getAuthHeaders()

  const res = await fetch(`${getApiBaseUrl()}${url}`, {
    ...options,
    headers: { ...headers, ...options?.headers },
  })

  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: res.statusText }))
    throw new Error(error.error?.message || error.message || `API error: ${res.statusText}`)
  }

  return res.json()
}

// Query keys
export const forumQueryKeys = {
  // Thread keys
  threads: () => ['forum', 'threads'] as const,
  threadsList: (params: ThreadListParams) => ['forum', 'threads', 'list', params] as const,
  thread: (id: string) => ['forum', 'threads', id] as const,
  threadWithPosts: (id: string, page: number) => ['forum', 'threads', id, 'posts', page] as const,
  allThreadsWithPosts: () => ['forum', 'threads', 'with-posts'] as const,

  // Post keys
  posts: (threadId: string) => ['forum', 'posts', threadId] as const,
  postsList: (params: PostListParams) => ['forum', 'posts', 'list', params] as const,
  post: (id: string) => ['forum', 'posts', id] as const,
  allPostsLists: () => ['forum', 'posts', 'lists'] as const,

  // Reaction keys
  reactions: (targetType: 'thread' | 'post', targetId: string) =>
    ['forum', 'reactions', targetType, targetId] as const,

  // Stats
  stats: (tenantId: string) => ['forum', 'stats', tenantId] as const,
}

// ============================================================
// Thread Queries
// ============================================================

/**
 * List threads with filtering and pagination
 */
export function useThreads(params: ThreadListParams) {
  const queryParams = new URLSearchParams()
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      queryParams.append(key, String(value))
    }
  })

  return useQuery({
    queryKey: forumQueryKeys.threadsList(params),
    queryFn: () => fetcher<PaginatedThreads>(`/api/forum/threads?${queryParams}`),
    staleTime: 1000 * 30, // 30 seconds
  })
}

/**
 * Get thread by ID
 */
export function useThread(id: string) {
  return useQuery({
    queryKey: forumQueryKeys.thread(id),
    queryFn: () => fetcher<ForumThread>(`/api/forum/threads/${id}`),
    enabled: !!id,
    staleTime: 1000 * 60, // 1 minute
  })
}

/**
 * Get thread with posts and reactions
 */
export function useThreadWithPosts(id: string, tenantId: string, page = 1, limit = 20) {
  return useQuery({
    queryKey: forumQueryKeys.threadWithPosts(id, page),
    queryFn: () =>
      fetcher<ForumThreadWithPosts>(
        `/api/forum/threads/${id}/details?tenant_id=${tenantId}&page=${page}&limit=${limit}`
      ),
    enabled: !!id && !!tenantId,
    staleTime: 1000 * 30, // 30 seconds
  })
}

// ============================================================
// Thread Mutations
// ============================================================

/**
 * Create a new thread
 */
export function useCreateThread() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: CreateThreadInput) => {
      return fetcher<ForumThread>('/api/forum/threads', {
        method: 'POST',
        body: JSON.stringify(data),
      })
    },
    onSuccess: (data, variables) => {
      // Invalidate threads list
      queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'forum' &&
          query.queryKey[1] === 'threads' &&
          query.queryKey[2] === 'list',
      })

      // Invalidate specific scope threads
      if (variables.scope_type && variables.scope_id) {
        queryClient.invalidateQueries({
          queryKey: forumQueryKeys.threadsList({
            tenant_id: variables.tenant_id,
            scope_type: variables.scope_type,
            scope_id: variables.scope_id,
          } as ThreadListParams),
        })
      }

      // Invalidate global threads if applicable
      if (variables.scope_type === 'global') {
        queryClient.invalidateQueries({
          queryKey: forumQueryKeys.threadsList({
            tenant_id: variables.tenant_id,
            scope_type: 'global',
            scope_id: null,
          } as ThreadListParams),
        })
      }

      // Invalidate stats
      queryClient.invalidateQueries({ queryKey: forumQueryKeys.stats(variables.tenant_id) })
    },
  })
}

/**
 * Update a thread
 */
export function useUpdateThread() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      id,
      data,
      tenantId,
    }: {
      id: string
      data: UpdateThreadInput
      tenantId: string
    }) => {
      return fetcher<ForumThread>(`/api/forum/threads/${id}?tenant_id=${tenantId}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      })
    },
    onSuccess: (data, variables) => {
      // Invalidate thread queries
      queryClient.invalidateQueries({ queryKey: forumQueryKeys.thread(variables.id) })
      queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'forum' &&
          query.queryKey[1] === 'threads' &&
          query.queryKey[3] === 'posts',
      })

      // Invalidate threads list
      queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'forum' &&
          query.queryKey[1] === 'threads' &&
          query.queryKey[2] === 'list',
      })
    },
  })
}

/**
 * Delete a thread (soft delete)
 */
export function useDeleteThread() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, tenantId }: { id: string; tenantId: string }) => {
      return fetcher<void>(`/api/forum/threads/${id}?tenant_id=${tenantId}`, {
        method: 'DELETE',
      })
    },
    onSuccess: (_, variables) => {
      // Invalidate all thread queries
      queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'forum' &&
          query.queryKey[1] === 'threads' &&
          query.queryKey[2] === 'list',
      })
      queryClient.invalidateQueries({ queryKey: forumQueryKeys.thread(variables.id) })
    },
  })
}

/**
 * Toggle thread pinned status
 */
export function useToggleThreadPinned() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, tenantId }: { id: string; tenantId: string }) => {
      return fetcher<ForumThread>(`/api/forum/threads/${id}/toggle-pinned?tenant_id=${tenantId}`, {
        method: 'PATCH',
      })
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: forumQueryKeys.thread(variables.id) })
      queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'forum' &&
          query.queryKey[1] === 'threads' &&
          query.queryKey[2] === 'list',
      })
    },
  })
}

/**
 * Toggle thread locked status
 */
export function useToggleThreadLocked() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, tenantId }: { id: string; tenantId: string }) => {
      return fetcher<ForumThread>(`/api/forum/threads/${id}/toggle-locked?tenant_id=${tenantId}`, {
        method: 'PATCH',
      })
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: forumQueryKeys.thread(variables.id) })
      queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'forum' &&
          query.queryKey[1] === 'threads' &&
          query.queryKey[2] === 'list',
      })
    },
  })
}

// ============================================================
// Post Queries
// ============================================================

/**
 * List posts in a thread
 */
export function usePosts(params: PostListParams) {
  const queryParams = new URLSearchParams()
  queryParams.append('thread_id', params.thread_id)
  if (params.tenant_id) queryParams.append('tenant_id', params.tenant_id)
  if (params.page) queryParams.append('page', String(params.page))
  if (params.limit) queryParams.append('limit', String(params.limit))
  if (params.sort_by) queryParams.append('sort_by', params.sort_by)
  if (params.sort_order) queryParams.append('sort_order', params.sort_order)

  return useQuery({
    queryKey: forumQueryKeys.postsList(params),
    queryFn: () => fetcher<PaginatedPosts>(`/api/forum/posts?${queryParams}`),
    enabled: !!params.thread_id,
    staleTime: 1000 * 30,
  })
}

/**
 * Get post by ID
 */
export function usePost(id: string) {
  return useQuery({
    queryKey: forumQueryKeys.post(id),
    queryFn: () => fetcher<ForumPost>(`/api/forum/posts/${id}`),
    enabled: !!id,
  })
}

// ============================================================
// Post Mutations
// ============================================================

/**
 * Create a new post (reply)
 */
export function useCreatePost() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: CreatePostInput) => {
      return fetcher<ForumPost>('/api/forum/posts', {
        method: 'POST',
        body: JSON.stringify(data),
      })
    },
    onSuccess: (data, variables) => {
      // Invalidate posts list for this thread
      queryClient.invalidateQueries({ queryKey: forumQueryKeys.posts(variables.thread_id) })
      queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] === 'forum' && query.queryKey[1] === 'posts',
      })

      // Invalidate thread with posts
      queryClient.invalidateQueries({
        queryKey: forumQueryKeys.threadWithPosts(variables.thread_id, 1),
      })

      // Invalidate thread to update reply_count
      queryClient.invalidateQueries({ queryKey: forumQueryKeys.thread(variables.thread_id) })

      // Invalidate threads list to update reply counts
      queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'forum' &&
          query.queryKey[1] === 'threads' &&
          query.queryKey[2] === 'list',
      })
    },
  })
}

/**
 * Update a post
 */
export function useUpdatePost() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      id,
      data,
      tenantId,
    }: {
      id: string
      data: UpdatePostInput
      tenantId: string
    }) => {
      return fetcher<ForumPost>(`/api/forum/posts/${id}?tenant_id=${tenantId}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      })
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: forumQueryKeys.post(variables.id) })
      queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] === 'forum' && query.queryKey[1] === 'posts',
      })
    },
  })
}

/**
 * Delete a post (soft delete)
 */
export function useDeletePost() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, tenantId }: { id: string; tenantId: string }) => {
      return fetcher<void>(`/api/forum/posts/${id}?tenant_id=${tenantId}`, {
        method: 'DELETE',
      })
    },
    onSuccess: (_, _variables) => {
      queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] === 'forum' && query.queryKey[1] === 'posts',
      })
    },
  })
}

// ============================================================
// Reaction Queries & Mutations
// ============================================================

/**
 * Get reactions for a target
 */
export function useReactions(targetType: 'thread' | 'post', targetId: string, tenantId: string) {
  return useQuery({
    queryKey: forumQueryKeys.reactions(targetType, targetId),
    queryFn: () =>
      fetcher<TargetReactions>(
        `/api/forum/reactions?target_type=${targetType}&target_id=${targetId}&tenant_id=${tenantId}`
      ),
    enabled: !!targetId && !!tenantId,
    staleTime: 1000 * 60,
  })
}

/**
 * Toggle a reaction
 */
export function useToggleReaction() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: ToggleReactionInput) => {
      const response = await fetch(`${getApiBaseUrl()}/api/forum/reactions/toggle`, {
        method: 'POST',
        headers: await getAuthHeaders(),
        body: JSON.stringify(data),
      })

      if (!response.ok && response.status !== 204) {
        const error = await response.json().catch(() => ({ message: response.statusText }))
        throw new Error(
          error.error?.message || error.message || `API error: ${response.statusText}`
        )
      }

      if (response.status === 204) {
        return null // Reaction was removed
      }

      return response.json()
    },
    onSuccess: (_, variables) => {
      // Invalidate reactions for this target
      queryClient.invalidateQueries({
        queryKey: forumQueryKeys.reactions(variables.target_type, variables.target_id),
      })

      // Invalidate thread/post to update like_count
      if (variables.target_type === 'thread') {
        queryClient.invalidateQueries({ queryKey: forumQueryKeys.thread(variables.target_id) })
        queryClient.invalidateQueries({
          predicate: (query) =>
            query.queryKey[0] === 'forum' &&
            query.queryKey[1] === 'threads' &&
            query.queryKey[2] === 'list',
        })
      } else {
        queryClient.invalidateQueries({ queryKey: forumQueryKeys.post(variables.target_id) })
        queryClient.invalidateQueries({
          predicate: (query) => query.queryKey[0] === 'forum' && query.queryKey[1] === 'posts',
        })
      }
    },
  })
}

// ============================================================
// Stats Query
// ============================================================

/**
 * Get forum statistics
 */
export function useForumStats(tenantId: string) {
  return useQuery({
    queryKey: forumQueryKeys.stats(tenantId),
    queryFn: () => fetcher<ForumStats>(`/api/forum/stats?tenant_id=${tenantId}`),
    enabled: !!tenantId,
    staleTime: 1000 * 60 * 5, // 5 minutes
  })
}
