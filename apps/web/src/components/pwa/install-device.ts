'use client'

import { useSyncExternalStore } from 'react'

import { INSTALL_OFFER_COOKIE, offeredWay, type InstallWay } from './install-offer'

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<unknown>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const STORAGE_KEY = 'sara.pwa-install'

interface Kept {
  /** The sign-in in which the person said "later". */
  later?: string
  installed?: boolean
}

let promptEvent: BeforeInstallPromptEvent | null = null
let memory: Kept & { offer?: string; shownWithoutStorage?: boolean } = {}
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())

// The browser may offer the installation long before anything that shows it is mounted: caught here,
// at import (RootExperienceBoundary imports this module on every route).
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    promptEvent = event as BeforeInstallPromptEvent
    emit()
  })
  window.addEventListener('appinstalled', () => {
    promptEvent = null
    markInstalled()
  })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useInstallPrompt(): BeforeInstallPromptEvent | null {
  return useSyncExternalStore(subscribe, () => promptEvent, () => null)
}

/** False on the server and while hydrating, true from the first render of everything mounted later. */
export function useOnClient(): boolean {
  return useSyncExternalStore(subscribe, () => true, () => false)
}

/** Opens the browser's own window. The event works once. */
export async function runInstallPrompt(): Promise<'accepted' | 'dismissed' | null> {
  const event = promptEvent
  if (!event) return null
  promptEvent = null
  try {
    await event.prompt()
    const { outcome } = await event.userChoice
    if (outcome === 'accepted') markInstalled()
    return outcome
  } finally {
    emit()
  }
}

function read(): Kept {
  try {
    return { ...(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}') as Kept), ...memory }
  } catch {
    return memory
  }
}

export function storageWorks(): boolean {
  try {
    window.localStorage.setItem(`${STORAGE_KEY}.probe`, '1')
    window.localStorage.removeItem(`${STORAGE_KEY}.probe`)
    return true
  } catch {
    return false
  }
}

function keep(change: Kept) {
  memory = { ...memory, ...change }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...read(), offer: undefined, shownWithoutStorage: undefined }))
  } catch {
    // Blocked or full: the answer holds for this page load.
  }
}

function writeCookie(value: string, maxAge: number) {
  try {
    document.cookie = `${INSTALL_OFFER_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax`
  } catch {
    // Without cookies the card comes with in-app navigation only.
  }
}

export function keepOffer(signIn: string, way: InstallWay) {
  memory.offer = `${signIn}.${way}`
  writeCookie(memory.offer, 400 * 24 * 60 * 60)
}

export function dropOffer() {
  delete memory.offer
  writeCookie('', 0)
}

export function storedOffer(signIn: string): InstallWay | null {
  if (!storageWorks() && memory.shownWithoutStorage) return null
  const cookie = document.cookie.split('; ').find((part) => part.startsWith(`${INSTALL_OFFER_COOKIE}=`))
  return offeredWay(memory.offer ?? cookie?.slice(INSTALL_OFFER_COOKIE.length + 1), signIn)
}

/** Blocked or full storage: the card shows at most once per page load. */
export function noteShown() {
  if (!storageWorks()) memory.shownWithoutStorage = true
}

export function shownAlreadyWithoutStorage(): boolean {
  return Boolean(memory.shownWithoutStorage) && !storageWorks()
}

export function markLater(signIn: string) {
  dropOffer()
  keep({ later: signIn })
  emit()
}

export function markInstalled() {
  dropOffer()
  keep({ installed: true })
  emit()
}

export const saidLater = (signIn: string) => read().later === signIn
export const wasInstalled = () => read().installed === true

export function isStandalone(): boolean {
  return (
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    ['standalone', 'fullscreen', 'minimal-ui'].some((mode) => window.matchMedia?.(`(display-mode: ${mode})`)?.matches)
  )
}

/** Phones and tablets: touch first, and no wider than the widest tablet. */
export function isPhoneOrTablet(): boolean {
  return window.matchMedia('(pointer: coarse)').matches && window.innerWidth <= 1366
}

/** iPadOS names itself a Mac; the touch points tell them apart. */
export function isIos(): boolean {
  const ua = navigator.userAgent
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
}

/** iPhone and iPad have no install window. Only browsers known to offer "Add to Home Screen" count. */
export function iosWay(): Exclude<InstallWay, 'prompt'> | null {
  const ua = navigator.userAgent
  if (/CriOS|EdgiOS|FxiOS/.test(ua)) return 'ios-browser'
  // In-app browsers carry no "Version/…Safari/" pair.
  return /Version\/[\d.]+.*Safari\//.test(ua) && !/Ddg\//.test(ua) ? 'ios' : null
}

/** Safari 17 and later on the Mac adds a page to the Dock. */
export function isMacSafari(): boolean {
  const ua = navigator.userAgent
  const version = /Version\/(\d+)[\d.]* Safari\//.exec(ua)
  return !isIos() && /Macintosh/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua) && Number(version?.[1]) >= 17
}

export function dialogOpen(): boolean {
  return [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]')].some(
    (element) => !element.closest('[inert], [aria-hidden="true"]')
  )
}
