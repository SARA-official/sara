/**
 * ThreadList Component
 *
 * Displays a list of forum threads with filters and pagination
 */

'use client'

import { useState } from 'react'
import { useThreads } from '@/lib/forum-queries'
import { ThreadCard } from './ThreadCard'
import {
  Button,
  Card,
  EmptyState,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
} from '@/design-system'
import type { ThreadListParams } from '@/lib/forum-types'
import Link from 'next/link'
import styles from './forum.module.css'

interface ThreadListProps {
  params: ThreadListParams
  showScope?: boolean
}

type ScopeFilter = 'all' | 'global' | 'task' | 'contact' | 'project' | 'company'
type ThreadStatus = NonNullable<ThreadListParams['status']>
type ThreadSortBy = NonNullable<ThreadListParams['sort_by']>
type ThreadSortOrder = NonNullable<ThreadListParams['sort_order']>

export function ThreadList({ params, showScope = false }: ThreadListProps) {
  const [search, setSearch] = useState(params.search || '')
  const [scopeType, setScopeType] = useState<ScopeFilter>(
    (params.scope_type as ScopeFilter) || 'all'
  )
  const [status, setStatus] = useState<ThreadStatus>(params.status || 'active')
  const [sortBy, setSortBy] = useState<ThreadSortBy>(params.sort_by || 'last_activity_at')
  const [sortOrder, setSortOrder] = useState<ThreadSortOrder>(params.sort_order || 'desc')
  const [page, setPage] = useState(params.page || 1)
  const [limit, setLimit] = useState(params.limit || 20)

  // Build query params
  const queryParams: ThreadListParams = {
    ...params,
    search: search || undefined,
    scope_type: scopeType === 'all' ? undefined : scopeType,
    status,
    sort_by: sortBy,
    sort_order: sortOrder,
    limit,
    page,
  }

  const { data, isLoading, isError, error } = useThreads(queryParams)

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault()
    setPage(1) // Reset to first page on search
  }

  const handlePreviousPage = () => {
    if (page > 1) setPage(page - 1)
  }

  const handleNextPage = () => {
    if (data && page < data.totalPages) setPage(page + 1)
  }

  const handleResetFilters = () => {
    setSearch('')
    setScopeType('all')
    setStatus('active')
    setSortBy('last_activity_at')
    setSortOrder('desc')
    setLimit(params.limit || 20)
    setPage(1)
  }

  if (isLoading) {
    return (
      <div className={styles.stack} aria-busy="true">
        {[...Array(5)].map((_, i) => (
          <Card key={i}>
            <div className={styles.stackTight}>
              <div className={styles.w50}>
                <Skeleton size="sm" />
              </div>
              <Skeleton size="sm" />
              <div className={styles.w25}>
                <Skeleton size="xs" />
              </div>
            </div>
          </Card>
        ))}
      </div>
    )
  }

  if (isError) {
    return <StateNotice kind="error" message={`Failed to load threads: ${error.message}`} />
  }

  if (!data || data.threads.length === 0) {
    return (
      <EmptyState
        state="empty"
        icon="entity.thread"
        title="No threads found"
        description={
          search
            ? 'Try different keywords or reset filters.'
            : 'Start the first discussion for this scope.'
        }
        action={
          <div className={styles.row}>
            <Button variant="neutral" onClick={handleResetFilters}>
              Reset Filters
            </Button>
            <Button asChild>
              <Link href="/forum/new">New Thread</Link>
            </Button>
          </div>
        }
      />
    )
  }

  return (
    <div className={styles.stack}>
      {/* Filters */}
      <form onSubmit={handleSearch} className={styles.stackTight}>
        <div className={styles.searchRow}>
          <SearchField
            className={styles.search}
            placeholder="Search title or content..."
            clearLabel="Clear search"
            value={search}
            onChange={setSearch}
          />
          <Button type="submit" size="sm" besideField>
            Apply
          </Button>
          <Button
            variant="neutral"
            size="sm"
            besideField
            leadingIcon="action.retry"
            onClick={handleResetFilters}
          >
            Reset
          </Button>
        </div>

        <div className={styles.filters}>
          <Select
            value={scopeType}
            onValueChange={(value) => {
              setScopeType(value as ScopeFilter)
              setPage(1)
            }}
          >
            <SelectTrigger fill size="sm" aria-label="Scope">
              <SelectValue placeholder="All scopes" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All scopes</SelectItem>
              <SelectItem value="global">Global</SelectItem>
              <SelectItem value="project">Projects</SelectItem>
              <SelectItem value="company">Companies</SelectItem>
              <SelectItem value="contact">Contacts</SelectItem>
              <SelectItem value="task">Tasks</SelectItem>
            </SelectContent>
          </Select>

          <Select
            value={status}
            onValueChange={(value) => {
              setStatus(value as ThreadStatus)
              setPage(1)
            }}
          >
            <SelectTrigger fill size="sm" aria-label="Status">
              <SelectValue placeholder="Status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="active">Active</SelectItem>
              <SelectItem value="archived">Archived</SelectItem>
              <SelectItem value="deleted">Deleted</SelectItem>
            </SelectContent>
          </Select>

          <Select
            value={sortBy}
            onValueChange={(value) => {
              setSortBy(value as ThreadSortBy)
              setPage(1)
            }}
          >
            <SelectTrigger fill size="sm" aria-label="Sort by">
              <SelectValue placeholder="Sort by" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="last_activity_at">Last activity</SelectItem>
              <SelectItem value="created_at">Created date</SelectItem>
              <SelectItem value="reply_count">Replies</SelectItem>
              <SelectItem value="like_count">Likes</SelectItem>
            </SelectContent>
          </Select>

          <Select
            value={sortOrder}
            onValueChange={(value) => {
              setSortOrder(value as ThreadSortOrder)
              setPage(1)
            }}
          >
            <SelectTrigger fill size="sm" aria-label="Order">
              <SelectValue placeholder="Order" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="desc">Descending</SelectItem>
              <SelectItem value="asc">Ascending</SelectItem>
            </SelectContent>
          </Select>

          <Select
            value={String(limit)}
            onValueChange={(value) => {
              setLimit(Number(value))
              setPage(1)
            }}
          >
            <SelectTrigger fill size="sm" aria-label="Per page">
              <SelectValue placeholder="Per page" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="10">10 / page</SelectItem>
              <SelectItem value="20">20 / page</SelectItem>
              <SelectItem value="50">50 / page</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </form>

      {/* Thread count */}
      <p className={styles.muted}>
        {data.total} {data.total === 1 ? 'thread' : 'threads'}
        {search && ` matching "${search}"`}
      </p>

      {/* Thread cards */}
      <div className={styles.stack}>
        {data.threads.map((thread) => (
          <ThreadCard key={thread.id} thread={thread} showScope={showScope} />
        ))}
      </div>

      {/* Pagination */}
      {data.totalPages > 1 && (
        <div className={styles.between}>
          <span className={styles.muted}>
            Page {data.page} of {data.totalPages}
          </span>
          <div className={styles.row}>
            <Button variant="neutral" size="sm" onClick={handlePreviousPage} disabled={page === 1}>
              Previous
            </Button>
            <Button
              variant="neutral"
              size="sm"
              onClick={handleNextPage}
              disabled={page >= data.totalPages}
            >
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
