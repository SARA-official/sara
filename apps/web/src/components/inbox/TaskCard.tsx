'use client'

import { useEffect, useRef, useState } from 'react'
import { Badge, Button, Card, SaraIcon, type IconName } from '@/design-system'
import { cn } from '@/lib/utils'
import styles from './inbox.module.css'
import { formatDisplayStamp } from '@/i18n/formats'

interface TaskCardProps {
  task: {
    id: string
    title: string
    description: string
    priority: 'low' | 'medium' | 'high' | 'urgent'
    source: 'email' | 'proposal' | 'reminder' | 'manual'
    createdAt: Date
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
  onSwipe: (direction: 'left' | 'right') => void
  swipeDirection: 'left' | 'right' | null
  onSwipeAnimationEnd?: () => void
}

const priorityConfig = {
  low: { tone: 'neutral', label: 'Low' },
  medium: { tone: 'info', label: 'Medium' },
  high: { tone: 'warning', label: 'High' },
  urgent: { tone: 'danger', label: 'Urgent' },
} as const

const sourceConfig: Record<TaskCardProps['task']['source'], { icon: IconName; label: string }> = {
  email: { icon: 'entity.email', label: 'Email' },
  proposal: { icon: 'entity.file', label: 'AI Proposal' },
  reminder: { icon: 'status.pending', label: 'Reminder' },
  manual: { icon: 'entity.contact', label: 'Manual' },
}

export function TaskCard({ task, onSwipe, swipeDirection, onSwipeAnimationEnd }: TaskCardProps) {
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null)
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 })
  const [isAnimatingOut, setIsAnimatingOut] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const dragOffsetRef = useRef({ x: 0, y: 0 })
  const dragStartRef = useRef<{ x: number; y: number } | null>(null)
  const activePointerIdRef = useRef<number | null>(null)
  const dragAxisRef = useRef<'x' | 'y' | null>(null)
  const onSwipeAnimationEndRef = useRef(onSwipeAnimationEnd)

  // Sync ref with state
  useEffect(() => {
    dragOffsetRef.current = dragOffset
  }, [dragOffset])

  useEffect(() => {
    dragStartRef.current = dragStart
  }, [dragStart])

  useEffect(() => {
    onSwipeAnimationEndRef.current = onSwipeAnimationEnd
  }, [onSwipeAnimationEnd])

  // Handle swipe animation
  useEffect(() => {
    if (!swipeDirection) {
      setIsAnimatingOut(false)
      return
    }

    setIsAnimatingOut(true)

    // Animate card flying off screen
    const flyOffDistance = window.innerWidth + 200
    const targetX = swipeDirection === 'right' ? flyOffDistance : -flyOffDistance
    setDragOffset({ x: targetX, y: 0 })

    // Notify parent after animation completes
    const timer = setTimeout(() => {
      onSwipeAnimationEndRef.current?.()
    }, 400) // Match transition duration

    return () => clearTimeout(timer)
  }, [swipeDirection])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        onSwipe('left')
      } else if (e.key === 'ArrowRight') {
        onSwipe('right')
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onSwipe])

  const finishDrag = (offsetX: number) => {
    const threshold = 50
    if (Math.abs(offsetX) > threshold) {
      onSwipe(offsetX > 0 ? 'right' : 'left')
    } else {
      dragOffsetRef.current = { x: 0, y: 0 }
      setDragOffset({ x: 0, y: 0 })
    }
    dragStartRef.current = null
    dragAxisRef.current = null
    activePointerIdRef.current = null
    setDragStart(null)
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isAnimatingOut || swipeDirection) return
    if (e.button !== 0 && e.pointerType === 'mouse') return
    // Pointer capture below would retarget the pointerup to the card, so a click on the Archive or
    // Approve button would never reach its onClick. Buttons are not drag handles.
    if ((e.target as HTMLElement).closest('button')) return

    const start = { x: e.clientX, y: e.clientY }
    activePointerIdRef.current = e.pointerId
    dragAxisRef.current = null
    dragStartRef.current = start
    dragOffsetRef.current = { x: 0, y: 0 }
    setDragStart(start)
    setDragOffset({ x: 0, y: 0 })
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current
    if (!start) return
    if (activePointerIdRef.current !== e.pointerId) return

    const deltaX = e.clientX - start.x
    const deltaY = e.clientY - start.y

    if (!dragAxisRef.current) {
      const axisThreshold = 8
      if (Math.abs(deltaX) < axisThreshold && Math.abs(deltaY) < axisThreshold) return
      dragAxisRef.current = Math.abs(deltaX) >= Math.abs(deltaY) ? 'x' : 'y'
    }

    if (dragAxisRef.current === 'y') return

    dragOffsetRef.current = { x: deltaX, y: deltaY }
    setDragOffset({ x: deltaX, y: deltaY })
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return
    const offset = dragOffsetRef.current
    finishDrag(offset.x)
  }

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return
    dragOffsetRef.current = { x: 0, y: 0 }
    setDragOffset({ x: 0, y: 0 })
    dragStartRef.current = null
    dragAxisRef.current = null
    activePointerIdRef.current = null
    setDragStart(null)
  }

  const transform = `translateX(${dragOffset.x}px) translateY(${dragOffset.y}px) rotate(${dragOffset.x * 0.1}deg) scale(${isAnimatingOut ? 0.8 : 1})`
  const opacity = isAnimatingOut ? 0 : Math.max(0.7, 1 - Math.abs(dragOffset.x) / 400)

  const showApproveIndicator = dragOffset.x > 50
  const showArchiveIndicator = dragOffset.x < -50

  return (
    <div className={styles.cardFrame}>
      {/* Swipe Indicators */}
      {showApproveIndicator || showArchiveIndicator ? (
        <div className={styles.indicator}>
          <Badge
            size="lg"
            tone={showApproveIndicator ? 'success' : 'danger'}
            icon={showApproveIndicator ? 'action.approve' : 'action.archive'}
          >
            {showApproveIndicator ? 'Approve' : 'Archive'}
          </Badge>
        </div>
      ) : null}

      {/* Main Card */}
      <div
        ref={cardRef}
        className={cn(styles.drag, isAnimatingOut && styles.dragLeaving)}
        style={{
          transform,
          opacity,
          touchAction: 'none',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      >
        <Card size="lg">
          <div className={styles.card}>
            <div className={styles.cardHead}>
              <Badge size="xs" tone={priorityConfig[task.priority].tone}>
                {priorityConfig[task.priority].label}
              </Badge>
              <span className={styles.legendItem}>
                <SaraIcon name={sourceConfig[task.source].icon} size="sm" decorative />
                {sourceConfig[task.source].label}
              </span>
            </div>

            <h2 className={styles.cardTitle}>{task.title}</h2>

            <div className={styles.legend}>
              {task.contact && (
                <span className={styles.legendItem}>
                  <SaraIcon name="entity.contact" size="sm" decorative />
                  {task.contact.name}
                </span>
              )}
              {task.project && (
                <span className={styles.legendItem}>
                  <SaraIcon name="entity.folder" size="sm" decorative />
                  {task.project.name}
                </span>
              )}
              <span className={styles.legendItem}>
                <SaraIcon name="status.pending" size="sm" decorative />
                {formatDisplayStamp(null, task.createdAt)}
              </span>
            </div>

            <p className={styles.cardText}>{task.description}</p>

            <div className={styles.decision}>
              <Button variant="neutral" leadingIcon="action.archive" onClick={() => onSwipe('left')}>
                Archive
              </Button>
              <Button leadingIcon="action.approve" onClick={() => onSwipe('right')}>
                Approve
              </Button>
            </div>
            <p className={styles.hint}>Swipe or drag left/right to act • Use arrow keys on desktop</p>
          </div>
        </Card>
      </div>
    </div>
  )
}
