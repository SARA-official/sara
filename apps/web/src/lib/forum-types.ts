/**
 * Forum Types
 *
 * Type definitions for forum-related data structures
 */

// Thread types
export interface ForumThread {
  id: string
  tenant_id: string
  scope_type: 'global' | 'project' | 'company' | 'contact' | 'task'
  scope_id: string | null
  category_id: string | null
  author_id: string
  author_type: 'user' | 'agent'
  title: string
  content: string
  tags: string[] | null
  view_count: number
  reply_count: number
  like_count: number
  is_pinned: boolean
  is_locked: boolean
  status: 'active' | 'archived' | 'deleted'
  metadata: Record<string, any>
  created_at: string
  updated_at: string
  last_activity_at: string
}

// Post types
export interface ForumPost {
  id: string
  tenant_id: string
  thread_id: string
  parent_id: string | null
  author_id: string
  author_type: 'user' | 'agent'
  content: string
  like_count: number
  is_deleted: boolean
  metadata: Record<string, any>
  created_at: string
  updated_at: string
}

// Reaction types
export interface ForumReaction {
  id: string
  tenant_id: string
  user_id: string
  target_type: 'thread' | 'post'
  target_id: string
  emoji: string
  created_at: string
}

export interface ReactionSummary {
  emoji: string
  count: number
  users: Array<{
    id: string
    name?: string
    avatar_url?: string
  }>
}

export interface TargetReactions {
  target_type: 'thread' | 'post'
  target_id: string
  reactions: ReactionSummary[]
  total_count: number
}

// Thread with posts and reactions
export interface ForumThreadWithPosts extends ForumThread {
  posts: ForumPost[]
  reactions: TargetReactions
}

// Pagination types
export interface PaginatedThreads {
  threads: ForumThread[]
  total: number
  page: number
  limit: number
  totalPages: number
}

export interface PaginatedPosts {
  posts: ForumPost[]
  total: number
  page: number
  limit: number
  totalPages: number
}

// Input types
export interface CreateThreadInput {
  tenant_id: string
  scope_type: 'global' | 'project' | 'company' | 'contact' | 'task'
  scope_id?: string | null
  category_id?: string | null
  author_id: string
  author_type?: 'user' | 'agent'
  title: string
  content: string
  tags?: string[]
  metadata?: Record<string, any>
}

export interface UpdateThreadInput {
  title?: string
  content?: string
  tags?: string[]
  is_pinned?: boolean
  is_locked?: boolean
  status?: 'active' | 'archived' | 'deleted'
  category_id?: string | null
  metadata?: Record<string, any>
}

export interface CreatePostInput {
  tenant_id: string
  thread_id: string
  parent_id?: string | null
  author_id: string
  author_type?: 'user' | 'agent'
  content: string
  metadata?: Record<string, any>
}

export interface UpdatePostInput {
  content?: string
  metadata?: Record<string, any>
}

export interface ToggleReactionInput {
  tenant_id: string
  user_id: string
  target_type: 'thread' | 'post'
  target_id: string
  emoji: string
}

// Query params types
export interface ThreadListParams {
  tenant_id: string
  scope_type?: 'global' | 'project' | 'company' | 'contact' | 'task'
  scope_id?: string | null
  category_id?: string
  author_id?: string
  search?: string
  status?: 'active' | 'archived' | 'deleted'
  page?: number
  limit?: number
  sort_by?: 'created_at' | 'last_activity_at' | 'reply_count' | 'like_count'
  sort_order?: 'asc' | 'desc'
}

export interface PostListParams {
  thread_id: string
  tenant_id?: string
  page?: number
  limit?: number
  sort_by?: 'created_at' | 'like_count'
  sort_order?: 'asc' | 'desc'
}

// Stats types
export interface ForumStats {
  total_threads: number
  total_posts: number
  total_reactions: number
  active_threads: number
  threads_by_scope: {
    global: number
    project: number
    company: number
    contact: number
    task: number
  }
}
