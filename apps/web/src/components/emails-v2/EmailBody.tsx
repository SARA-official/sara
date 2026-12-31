'use client'

import { useLayoutEffect, useRef } from 'react'
import { Skeleton } from '@/design-system'
import { useMobileNavigationViewport } from '@/design-system/layout/MobileNavigation'
import { EMAIL_BODY_CSS } from './email-body-css'
import { linkifyText } from './email-html'
import styles from './EmailBody.module.css'

/**
 * HTML body of a mail inside its own shadow root. The mail's markup and inline styles cannot reach
 * the app, and the app's stylesheets (prose, resets, utility classes) cannot reach the mail.
 * `html` must come from `prepareEmailHtml` (sanitised); it is never raw mail input.
 */
/** Smallest scale a wide mail is shrunk to; below it the mail scrolls sideways inside its own box. */
export const EMAIL_FIT_MIN_SCALE = 0.4
/** Phone floor: text stays readable (about 10 px of a 14 px body); a wider mail pans sideways inside its box. */
export const EMAIL_FIT_MIN_SCALE_PHONE = 0.7

/**
 * Fits the mail into the host width: measures the natural width (scrollWidth at scale 1), scales it
 * down with a transform when wider (never up, never below the floor) and sizes the wrapper to the
 * scaled box. Returns the scale used.
 */
export function fitEmailBody(
  host: HTMLElement,
  fit: HTMLElement,
  mail: HTMLElement,
  minScale: number = EMAIL_FIT_MIN_SCALE
): number {
  mail.style.transform = ''
  mail.style.width = ''
  mail.removeAttribute('data-clamped')
  fit.style.width = ''
  fit.style.height = ''
  const available = host.clientWidth
  const natural = Math.max(mail.scrollWidth, mail.offsetWidth)
  if (!available || natural <= available) return 1
  const scale = Math.max(minScale, available / natural)
  const clamped = available / natural < minScale
  if (clamped) mail.setAttribute('data-clamped', '')
  // Phone: keep the natural width and pan (host scrolls sideways); desktop keeps the squeezed layout.
  const width = clamped && minScale === EMAIL_FIT_MIN_SCALE ? mail.offsetWidth : natural
  // Lay the mail out at its natural width, then scale the box; text, links and find-in-page keep working.
  mail.style.width = `${width}px`
  mail.style.transform = `scale(${scale})`
  fit.style.width = `${Math.ceil(width * scale)}px`
  fit.style.height = `${Math.ceil(mail.offsetHeight * scale)}px`
  return scale
}

export function EmailHtmlBody({ html }: { html: string }) {
  const isPhone = useMobileNavigationViewport()
  const minScale = isPhone ? EMAIL_FIT_MIN_SCALE_PHONE : EMAIL_FIT_MIN_SCALE
  const hostRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
    root.innerHTML = `<style>${EMAIL_BODY_CSS}</style><div class="fit"><div class="mail">${html}</div></div>`
    const fit = root.querySelector<HTMLElement>('.fit')
    const mail = root.querySelector<HTMLElement>('.mail')
    if (!fit || !mail) return
    let frame = 0
    const refit = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        fitEmailBody(host, fit, mail, minScale)
        host.dataset.emailFitScale = String(
          Math.round((mail.getBoundingClientRect().width / (mail.offsetWidth || 1)) * 100) / 100
        )
      })
    }
    refit()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(refit)
    observer?.observe(host)
    // Images change the natural width and height when they arrive ("Bilder laden", lazy loading).
    root.addEventListener('load', refit, true)
    root.addEventListener('error', refit, true)
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      root.removeEventListener('load', refit, true)
      root.removeEventListener('error', refit, true)
    }
  }, [html, minScale])
  return <div ref={hostRef} data-email-body="" data-email-body-kind="html" />
}

/** Text part of a mail that has no HTML part: line breaks kept, http(s) links made clickable, nothing else. */
export function EmailTextBody({ text }: { text: string }) {
  return (
    <div data-email-body="" data-email-body-kind="text" className={styles.text}>
      {linkifyText(text).map((segment, index) =>
        segment.kind === 'link' ? (
          <a key={index} href={segment.value} target="_blank" rel="noopener noreferrer nofollow">
            {segment.value}
          </a>
        ) : (
          segment.value
        )
      )}
    </div>
  )
}

/** Stand-in while the mail body is fetched: lines of the body's shape, no text. */
export function EmailBodySkeleton({ label }: { label: string }) {
  return (
    <div className={styles.skeleton} aria-busy="true" aria-label={label} role="status">
      <Skeleton size="sm" />
      <Skeleton size="sm" />
      <span className={styles.skeletonShort}>
        <Skeleton size="sm" />
      </span>
    </div>
  )
}
