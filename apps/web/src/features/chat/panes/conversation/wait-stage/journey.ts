/**
 * The end of the waiting stage (decided 2026-12-29): SARA travels in an arc from the scene to the place
 * of the answer's avatar and types on there until the answer is there; then the film becomes the
 * portrait and the text opens downwards.
 *
 * She is drawn by hand, inside the face of the avatar she is on her way to. So there is one SARA at every
 * moment (the face shows nothing else meanwhile), she moves with that row when the view scrolls, and a row
 * that goes away takes her with it. React does not know about her: the row she goes to can be another one
 * than the row she started in, when the saved message takes the turn over.
 */

import { SARA_TYPING_CLIP } from '@/lib/sara-portrait'

import { SARA_PORTRAIT_SRC } from '../../../model/portrait'
import { stageClipSource } from './stage-clips'
import styles from './StageJourney.module.css'

export const TRAVEL_MS = 1150
export const FILM_OUT_MS = 320
export const OPEN_MS = 760
/** The shortest rest of a way that changes its end. */
const REST_MS = 300
/** How far the arc rises above the straight way. */
const LIFT_PX = 26
/** What of a text is there from the first moment: its first line. */
const FIRST_LINE_PX = 26
const CLIP_SIZE = 240

/** What the stage showed of SARA when she left it. */
export interface StagePicture {
  /** Where she stood; null when the reader could not see her, then there is no way to watch. */
  rect: DOMRect | null
  /** The frame of the clip that lay over her portrait, if one did. */
  frame: HTMLElement | null
  /** Where her typing goes on. */
  clipAt: number
}

export interface Journey {
  /** False once she stands there as her portrait and nothing is left to do. */
  readonly busy: boolean
  /** The place is now another face: she goes on there from where she is. */
  moveTo: (face: HTMLElement) => void
  /** The answer is there: the film becomes the portrait, on the way or at her place. */
  arrive: () => void
  end: () => void
}

export function readStagePicture(stage: HTMLElement): StagePicture | null {
  const portrait = stage.querySelector<HTMLElement>('[data-chat-wait-portrait]')
  if (!portrait) return null
  const rect = portrait.getBoundingClientRect()
  const view = portrait.closest('[data-sara-scroll-owner]')?.getBoundingClientRect()
  const seen =
    rect.width > 0 &&
    rect.bottom > (view?.top ?? 0) &&
    rect.top < (view?.bottom ?? window.innerHeight)
  const shown = portrait.querySelector<HTMLElement>('video[data-shown], img[data-shown]')
  let frame: HTMLElement | null = null
  let clipAt = 0
  if (shown instanceof HTMLVideoElement) {
    if (shown.dataset.clip === 'keys') clipAt = shown.currentTime
    if (shown.readyState >= 2) {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = CLIP_SIZE
      canvas.getContext('2d')?.drawImage(shown, 0, 0, CLIP_SIZE, CLIP_SIZE)
      frame = canvas
    }
  } else if (shown) frame = shown.cloneNode() as HTMLElement
  frame?.removeAttribute('class')
  return { rect: seen ? rect : null, frame, clipAt }
}

/** The way as keyframes, relative to where she starts. The end pops once. */
function arc(from: DOMRect, to: DOMRect, lift: number): Keyframe[] {
  const dx = to.left - from.left
  const dy = to.top - from.top
  const scale = to.width / from.width
  const at = (x: number, y: number, z: number) => `translate(${x}px, ${y}px) scale(${z})`
  const steps = 20
  const frames: Keyframe[] = Array.from({ length: steps + 1 }, (_, index) => {
    const t = index / steps
    return {
      transform: at(
        2 * (1 - t) * t * dx * 1.05 + t * t * dx,
        2 * (1 - t) * t * dy * 0.12 + t * t * dy - lift * Math.sin(Math.PI * t),
        1 + (scale - 1) * Math.pow(t, 0.85)
      ),
      offset: t * 0.84,
    }
  })
  const pop = (z: number) =>
    at(dx - (to.width * (z - 1)) / 2, dy - (to.height * (z - 1)) / 2, scale * z)
  frames.push({ transform: pop(1.14), offset: 0.91 }, { transform: pop(1), offset: 1 })
  return frames
}

/**
 * SARA on her way to `face`, or already there when `picture` has no place she could be seen at.
 * `writing` keeps her typing until the answer is there.
 */
export function startJourney(
  face: HTMLElement,
  picture: StagePicture | null,
  writing: boolean
): Journey {
  const flyer = document.createElement('span')
  flyer.className = styles.flyer ?? ''
  flyer.setAttribute('data-chat-journey', '')
  flyer.setAttribute('aria-hidden', 'true')
  if (SARA_PORTRAIT_SRC) {
    const portrait = document.createElement('img')
    portrait.src = SARA_PORTRAIT_SRC
    portrait.alt = ''
    flyer.append(portrait)
  }
  const film = document.createElement('span')
  film.className = styles.film ?? ''
  if (picture?.frame) film.append(picture.frame)
  flyer.append(film)

  let host = face
  let done = false
  let landed = true
  let faded = false
  let flight: Animation | null = null
  let flightEnds = 0
  let loop = 0
  let landing = 0
  let fading = 0

  const attach = (to: HTMLElement) => {
    host = to
    host.setAttribute('data-journey', '')
    if (styles.host) host.classList.add(styles.host)
    host.append(flyer)
  }
  const leave = () => {
    host.removeAttribute('data-journey')
    if (styles.host) host.classList.remove(styles.host)
    host.parentElement?.style.removeProperty('z-index')
    flyer.remove()
  }
  const still = () => {
    flyer.removeAttribute('data-flying')
    flyer.removeAttribute('style')
    host.parentElement?.style.removeProperty('z-index')
    window.clearTimeout(landing)
    if (flight) {
      flight.onfinish = null
      flight.cancel()
      flight = null
    }
  }
  const end = () => {
    if (done) return
    done = true
    still()
    window.clearTimeout(fading)
    cancelAnimationFrame(loop)
    leave()
  }
  const settle = () => {
    if (landed && faded) end()
  }
  const land = () => {
    if (done) return
    still()
    landed = true
    settle()
  }
  const fly = (from: DOMRect, ms: number, lift: number) => {
    const to = host.getBoundingClientRect()
    landed = true
    if (!to.width || !from.width || typeof flyer.animate !== 'function') return settle()
    landed = false
    flyer.setAttribute('data-flying', '')
    flyer.style.left = `${from.left - to.left}px`
    flyer.style.top = `${from.top - to.top}px`
    flyer.style.width = `${from.width}px`
    flyer.style.height = `${from.height}px`
    // Above what lies between the scene and her place.
    host.parentElement?.style.setProperty('z-index', '3')
    flight = flyer.animate(arc(from, to, lift), {
      duration: ms,
      easing: 'cubic-bezier(0.4, 0, 0.3, 1)',
      fill: 'both',
    })
    flight.onfinish = land
    flightEnds = Date.now() + ms
    // A phone in the background may never report the end.
    landing = window.setTimeout(land, ms + 250)
  }

  attach(face)
  if (writing) {
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    const show = () => video.setAttribute('data-playing', '')
    // Jump only once it runs: a clip told where to start before it has loaded can stand still in WebKit.
    const go = () => {
      const from = picture?.clipAt ?? 0
      if (from <= 0) return show()
      video.addEventListener('seeked', show, { once: true })
      video.currentTime = from
    }
    video.addEventListener('playing', go, { once: true })
    video.src = stageClipSource(SARA_TYPING_CLIP.src)
    film.append(video)
    // A phone in low power mode starts no clip: then the picture under it stays.
    video.play()?.catch(() => {})
    const type = () => {
      if (!flyer.isConnected) return
      if (video.currentTime >= SARA_TYPING_CLIP.holdTo) video.currentTime = SARA_TYPING_CLIP.holdFrom
      loop = requestAnimationFrame(type)
    }
    loop = requestAnimationFrame(type)
  }
  if (picture?.rect) fly(picture.rect, TRAVEL_MS, LIFT_PX)

  return {
    get busy() {
      return !done
    },
    moveTo(to) {
      if (done || to === host) return
      const from = landed ? null : flyer.getBoundingClientRect()
      const rest = Math.max(REST_MS, flightEnds - Date.now())
      still()
      leave()
      attach(to)
      if (from) fly(from, rest, LIFT_PX * Math.min(1, rest / TRAVEL_MS))
      else landed = true
      settle()
    },
    arrive() {
      if (done || fading || faded) return
      cancelAnimationFrame(loop)
      film.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: FILM_OUT_MS, fill: 'forwards' })
      fading = window.setTimeout(() => {
        faded = true
        settle()
      }, FILM_OUT_MS)
    },
    end,
  }
}

/**
 * The answer's text opens downwards from its first line, as far as the screen reaches. `elapsed` is for
 * the row that takes the answer over while it opens.
 */
export function openDownwards(text: HTMLElement, elapsed = 0): void {
  const height = text.offsetHeight
  if (typeof text.animate !== 'function' || elapsed >= OPEN_MS || height <= FIRST_LINE_PX) return
  const seen = Math.min(height, window.innerHeight)
  // The sides stay open for what reaches out of the text column.
  const clip = (below: number) => ({ clipPath: `inset(0px -24px ${below}px -24px)` })
  const opening = text.animate(
    [clip(height - FIRST_LINE_PX), { ...clip(height - seen), offset: 0.99 }, clip(0)],
    { duration: OPEN_MS, easing: 'cubic-bezier(0.3, 0, 0.4, 1)' }
  )
  opening.currentTime = elapsed
}

/** The saved answer that stands where this row's turn was: its face and its text. */
export function savedAnswerAfter(row: HTMLElement): { face: HTMLElement; text: HTMLElement } | null {
  for (let next = row.nextElementSibling; next; next = next.nextElementSibling) {
    if (!(next instanceof HTMLElement) || next.dataset.role !== 'assistant') continue
    // An answer under an artefact shares that row's avatar.
    if (next.hasAttribute('data-artifact-group-continuation')) continue
    const face = next.querySelector<HTMLElement>('[data-chat-avatar-slot]')?.firstElementChild
    const text = next.querySelector<HTMLElement>('[data-sara-chat-message-column]')
    if (face instanceof HTMLElement && text) return { face, text }
  }
  return null
}
