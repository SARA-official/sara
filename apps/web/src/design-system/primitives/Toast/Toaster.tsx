'use client'

import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from './Toast'
import {
  TOAST_LIMIT,
  resolveToastKind,
  useToast,
  type ToastVariant,
  type ToasterToast,
} from './toast-store'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { SaraIcon } from '../../icons/SaraIcon'
import type { IconName } from '../../icons/icon-types'

export function Toaster() {
  const { toasts } = useToast()
  // One list, at most TOAST_LIMIT at a time (oldest on top). The rest wait in the store and take a
  // free slot one by one when an earlier toast has left.
  return (
    <ToastProvider>
      {toasts.slice(0, TOAST_LIMIT).map((item) => (
        <ToastItem key={item.id} {...item} kind={resolveToastKind(item)} />
      ))}
      <ToastViewport kind="notice" />
    </ToastProvider>
  )
}

function ToastItem({
  id,
  title,
  description,
  action,
  variant = 'default',
  kind = 'notice',
  onShown,
  ...props
}: ToasterToast) {
  const translate = useTranslations('notifications')
  const element = useRef<HTMLLIElement>(null)
  const shown = useRef(false)
  useEffect(() => {
    if (!onShown || props.open === false || shown.current) return
    let frame = 0
    let stopped = false
    const check = () => {
      if (stopped || shown.current || document.visibilityState !== 'visible') return
      const node = element.current
      const rect = node?.getBoundingClientRect()
      const css = node ? getComputedStyle(node) : null
      // Wait for the entrance animation and a foreground paint. A queued/hidden toast is not delivery.
      if (
        !node?.isConnected ||
        !rect ||
        css?.display === 'none' ||
        css?.visibility === 'hidden' ||
        css?.opacity === '0' ||
        rect.width <= 0 ||
        rect.height <= 0 ||
        rect.left < 0 ||
        rect.top < 0 ||
        rect.right > window.innerWidth ||
        rect.bottom > window.innerHeight
      ) {
        frame = requestAnimationFrame(check)
        return
      }
      shown.current = true
      onShown()
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(check)
      })
    }
    document.addEventListener('visibilitychange', schedule)
    schedule()
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', schedule)
    }
  }, [onShown, props.open])
  const iconName = getToastIconName(variant)
  // A one-line toast whose text wraps (narrow phone) switches to the stacked layout as well: X at
  // the top right, action at the bottom right. It never switches back, so it cannot flicker.
  const textRef = useRef<HTMLDivElement>(null)
  const [wrapped, setWrapped] = useState(false)
  useLayoutEffect(() => {
    const node = textRef.current
    if (!node || wrapped) return
    const measure = () => {
      if (node.scrollHeight > 24) setWrapped(true)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [wrapped, title, description])
  const finite = typeof props.duration === 'number' && Number.isFinite(props.duration)
  const isError = variant === 'destructive'
  return (
    <Toast
      ref={element}
      data-toast-id={id}
      variant={variant}
      kind={kind}
      data-stacked={description || wrapped ? 'true' : undefined}
      duration={props.duration}
      type={props.type}
      open={props.open}
      onOpenChange={props.onOpenChange}
    >
      <SaraIcon name={iconName} size="md" className="sara-toast__icon" decorative />
      <div ref={textRef} className="sara-toast__text" data-has-description={description ? 'true' : undefined}>
        {title && <ToastTitle>{title}</ToastTitle>}
        {description && <ToastDescription>{description}</ToastDescription>}
      </div>
      {/* Stacked toasts (title + text) put the X at the top right and the action at the bottom
          right; one-line toasts keep both in the row (the wrapper then has no box). */}
      <div className="sara-toast__side">
        {isError && (
          <ToastClose
            aria-label={translate('page.actions.dismiss')}
            title={translate('page.actions.dismiss')}
          />
        )}
        {action}
      </div>
      {finite && (
        <span
          className="sara-toast__progress"
          aria-hidden="true"
          style={{ ['--sara-toast-duration' as string]: `${props.duration}ms` }}
        />
      )}
    </Toast>
  )
}

function getToastIconName(variant: ToastVariant): IconName {
  switch (variant) {
    case 'success':
    case 'confirmation':
      return 'status.success'
    case 'warning':
      return 'status.warning'
    case 'destructive':
      return 'status.error'
    case 'info':
    case 'default':
    default:
      return 'status.info'
  }
}
