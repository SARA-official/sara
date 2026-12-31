'use client'

import { useCallback, useEffect, useState } from 'react'
import { TaskCard } from './TaskCard'
import { Alert, Button, Card, EmptyState, PageHeader, Progress, SaraIcon, Skeleton, useToast } from '@/design-system'
import { IdentityBar } from '@/components/mobile'
import { useRouter } from 'next/navigation'
import {
  acceptProposal,
  getProposalById,
  getProposals,
  rejectProposal,
  updateProposal,
  type Proposal,
  type ProposalStatus,
} from '@/lib/api/proposals'
import styles from './inbox.module.css'

interface Task {
  id: string
  proposalId: string
  title: string
  description: string
  priority: 'low' | 'medium' | 'high' | 'urgent'
  source: 'email' | 'proposal' | 'reminder' | 'manual'
  createdAt: Date
  proposalStatus: ProposalStatus
  contact?: {
    id: string
    name: string
    avatar?: string
  }
  project?: {
    id: string
    name: string
  }
}

interface LastSwipeAction {
  task: Task
  index: number
  direction: 'left' | 'right'
}

function summarizeProposalText(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (!compact) return 'Untitled proposal'
  const split = compact.match(/^(.{1,90}?)([.!?](\s|$)|$)/)
  return (split?.[1] || compact).slice(0, 90)
}

function priorityFromProposal(proposal: Proposal): Task['priority'] {
  if (proposal.type === 'next_action') return 'urgent'
  if (proposal.type === 'action_plan') return 'high'
  if (proposal.type === 'response_strategy') return 'high'
  if (proposal.type === 'email_draft') return 'medium'
  return 'low'
}

function toInboxTask(proposal: Proposal): Task {
  const description = (proposal.final_text || proposal.original_text || '').trim()
  const contactName = proposal.contact_id ? `Contact ${proposal.contact_id.slice(0, 8)}` : undefined
  const projectName = proposal.project_id ? `Project ${proposal.project_id.slice(0, 8)}` : undefined
  const createdAt = new Date(proposal.created_at)

  return {
    id: `proposal:${proposal.id}`,
    proposalId: proposal.id,
    title: summarizeProposalText(description),
    description: description || 'No proposal text available.',
    priority: priorityFromProposal(proposal),
    source: 'proposal',
    createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
    proposalStatus: proposal.status,
    ...(proposal.contact_id
      ? {
          contact: {
            id: proposal.contact_id,
            name: contactName || 'Linked contact',
          },
        }
      : {}),
    ...(proposal.project_id
      ? {
          project: {
            id: proposal.project_id,
            name: projectName || 'Linked project',
          },
        }
      : {}),
  }
}

export function InboxView() {
  const router = useRouter()
  const { toast } = useToast()
  const [tasks, setTasks] = useState<Task[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [currentIndex, setCurrentIndex] = useState(0)
  const [swipeDirection, setSwipeDirection] = useState<'left' | 'right' | null>(null)
  const [animatingTaskId, setAnimatingTaskId] = useState<string | null>(null)
  const [processedCount, setProcessedCount] = useState(0)
  const [lastSwipeAction, setLastSwipeAction] = useState<LastSwipeAction | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)

  const currentTask = tasks[currentIndex]
  const currentProposalId = currentTask?.proposalId
  const currentProposalStatus = currentTask?.proposalStatus
  const isAnimating = !!swipeDirection

  useEffect(() => {
    if (!currentProposalId || currentProposalStatus !== 'proposed') return
    void getProposalById(currentProposalId).catch((error) => {
      // The exact-card GET is only the prediction-open signal; keep the existing Inbox decision
      // flow available if this optional background observation cannot be scheduled.
      console.warn('Unable to request proposal review snapshot for visible Inbox card', error)
    })
  }, [currentProposalId, currentProposalStatus])

  useEffect(() => {
    const prevHtmlOverflow = document.documentElement.style.overflow
    const prevBodyOverflow = document.body.style.overflow
    document.documentElement.style.overflow = 'hidden'
    document.body.style.overflow = 'hidden'

    return () => {
      document.documentElement.style.overflow = prevHtmlOverflow
      document.body.style.overflow = prevBodyOverflow
    }
  }, [])

  const finalizeSwipe = useCallback(
    (taskId: string | null, direction: 'left' | 'right' | null) => {
      if (!taskId) return

      const removedIndex = tasks.findIndex((task) => task.id === taskId)
      if (removedIndex === -1) {
        setSwipeDirection(null)
        setAnimatingTaskId(null)
        return
      }

      const removedTask = tasks[removedIndex]
      const nextLength = Math.max(0, tasks.length - 1)

      setTasks((prev) => prev.filter((task) => task.id !== taskId))

      if (removedTask) {
        if (direction) {
          setLastSwipeAction({
            task: removedTask,
            index: removedIndex,
            direction,
          })
        }
        setProcessedCount((prev) => prev + 1)
        setCurrentIndex((prevIndex) => {
          if (nextLength === 0) return 0
          if (removedIndex < prevIndex) return prevIndex - 1
          if (prevIndex >= nextLength) return nextLength - 1
          return prevIndex
        })

        if (direction === 'right') {
          void acceptProposal(removedTask.proposalId).catch((error) => {
            toast({
              variant: 'destructive',
              title: 'Failed to approve proposal',
              description: error instanceof Error ? error.message : 'Unexpected error',
            })
          })
        } else if (direction === 'left') {
          void rejectProposal(removedTask.proposalId, 'Archived from inbox').catch((error) => {
            toast({
              variant: 'destructive',
              title: 'Failed to archive proposal',
              description: error instanceof Error ? error.message : 'Unexpected error',
            })
          })
        }
      }

      setSwipeDirection(null)
      setAnimatingTaskId(null)
    },
    [tasks, toast]
  )

  const handleSwipe = (direction: 'left' | 'right') => {
    if (!currentTask || isAnimating) return
    setSwipeDirection(direction)
    setAnimatingTaskId(currentTask.id)
  }

  const handleSwipeAnimationEnd = () => {
    finalizeSwipe(animatingTaskId, swipeDirection)
  }

  useEffect(() => {
    if (!swipeDirection || !animatingTaskId) return

    // Fallback to guarantee state advances even if child animation callback is missed.
    const timer = window.setTimeout(() => {
      finalizeSwipe(animatingTaskId, swipeDirection)
    }, 650)

    return () => window.clearTimeout(timer)
  }, [swipeDirection, animatingTaskId, finalizeSwipe])

  useEffect(() => {
    let mounted = true
    setIsLoading(true)
    setLoadError(null)

    void getProposals({ status: 'proposed' })
      .then((proposals) => {
        if (!mounted) return
        const nextTasks = proposals.map(toInboxTask)
        setTasks(nextTasks)
        setCurrentIndex(0)
        setProcessedCount(0)
      })
      .catch((error) => {
        if (!mounted) return
        setLoadError(error instanceof Error ? error.message : 'Failed to load inbox proposals')
      })
      .finally(() => {
        if (!mounted) return
        setIsLoading(false)
      })

    return () => {
      mounted = false
    }
  }, [loadAttempt])

  const handleUndo = () => {
    if (!lastSwipeAction || isAnimating) return
    const { task, index } = lastSwipeAction

    setTasks((prev) => {
      const insertAt = Math.min(Math.max(index, 0), prev.length)
      const next = [...prev]
      next.splice(insertAt, 0, task)
      return next
    })
    setCurrentIndex(() => Math.max(0, index))
    setProcessedCount((prev) => Math.max(0, prev - 1))
    setLastSwipeAction(null)

    void updateProposal(task.proposalId, { status: 'proposed', feedback_notes: null }).catch(
      (error) => {
        toast({
          variant: 'destructive',
          title: 'Failed to undo proposal action',
          description: error instanceof Error ? error.message : 'Unexpected error',
        })
      }
    )
  }

  const handleSkip = () => {
    if (currentIndex < tasks.length - 1) {
      setCurrentIndex((prev) => prev + 1)
    }
  }

  const handlePrevious = () => {
    if (currentIndex > 0) {
      setCurrentIndex((prev) => prev - 1)
    }
  }

  const totalCount = tasks.length + processedCount
  const currentTaskNumber = Math.min(totalCount, processedCount + currentIndex + 1)
  const progressPct = totalCount === 0 ? 0 : Math.round((processedCount / totalCount) * 100)
  const stats = {
    total: totalCount,
    remaining: tasks.length,
    completed: processedCount,
    archived: processedCount,
  }

  const undo = lastSwipeAction ? (
    <Button onClick={handleUndo} variant="neutral" size="sm" leadingIcon="action.undo">
      Undo {lastSwipeAction.direction === 'left' ? 'archive' : 'approve'}
    </Button>
  ) : null

  if (isLoading) {
    return (
      <div className={styles.page}>
        <IdentityBar />
        <main className={styles.center}>
          <Card className={styles.stack} role="status" aria-label="Loading proposals">
            <Skeleton size="sm" />
            <Skeleton size="md" />
            <Skeleton size="lg" />
          </Card>
        </main>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className={styles.page}>
        <IdentityBar />
        <main className={styles.center}>
          <div className={styles.stack}>
            <Alert tone="danger" description={loadError} />
            <Button onClick={() => setLoadAttempt((attempt) => attempt + 1)} variant="neutral">
              Retry
            </Button>
          </div>
        </main>
      </div>
    )
  }

  if (tasks.length === 0) {
    return (
      <div className={styles.page}>
        <IdentityBar />
        <main className={styles.center}>
          <div className={styles.stack}>
            <EmptyState
              state="empty"
              presentation="first-use"
              icon="status.success"
              title="All caught up!"
              description="No proposals need review right now."
              action={
                <>
                  <Button
                    variant="neutral"
                    onClick={() => setLoadAttempt((attempt) => attempt + 1)}
                  >
                    Check again
                  </Button>
                  <Button onClick={() => router.push('/')}>Go to Start</Button>
                </>
              }
            />
            {undo ? <div className={styles.actions}>{undo}</div> : null}
          </div>
        </main>
      </div>
    )
  }

  return (
    <div className={styles.page}>
      {/* Mobile Identity Bar */}
      <IdentityBar />
      <main className={styles.scroller}>
        <div className={styles.column}>
          <PageHeader title="Unified Inbox" description={`${stats.remaining} tasks remaining`} />
          <Progress
            label={`Task ${currentTaskNumber} of ${stats.total}`}
            statusText={`${progressPct}% complete`}
            value={progressPct}
          />

          {/* Task Card Stack */}
          <div className={styles.deck}>
            {currentTask && !isAnimating && (
              <TaskCard
                key={currentTask.id}
                task={currentTask}
                onSwipe={handleSwipe}
                swipeDirection={swipeDirection}
                onSwipeAnimationEnd={handleSwipeAnimationEnd}
              />
            )}
            {currentTask && isAnimating && animatingTaskId === currentTask.id && (
              <TaskCard
                key={currentTask.id}
                task={currentTask}
                onSwipe={() => {}}
                swipeDirection={swipeDirection}
                onSwipeAnimationEnd={handleSwipeAnimationEnd}
              />
            )}
          </div>

          {undo ? <div className={styles.actions}>{undo}</div> : null}

          {/* Navigation Buttons */}
          <div className={styles.actions}>
            <Button
              variant="neutral"
              leadingIcon="navigation.chevronLeft"
              onClick={handlePrevious}
              disabled={currentIndex === 0}
            >
              Previous
            </Button>
            <Button
              variant="neutral"
              trailingIcon="navigation.chevronRight"
              onClick={handleSkip}
              disabled={currentIndex >= tasks.length - 1}
            >
              Skip
            </Button>
          </div>

          {/* Action Legend */}
          <div className={styles.legend}>
            <span className={styles.legendItem}>
              <SaraIcon name="action.archive" size="sm" decorative />
              Swipe Left - Archive
            </span>
            <span className={styles.legendItem}>
              <SaraIcon name="action.approve" size="sm" decorative />
              Swipe Right - Approve
            </span>
          </div>
        </div>
      </main>
    </div>
  )
}
