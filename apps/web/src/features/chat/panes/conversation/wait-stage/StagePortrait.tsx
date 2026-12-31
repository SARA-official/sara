'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Avatar } from '@/design-system'
import { SARA_LOOKING_CLIP, SARA_THINKING_CLIP, SARA_TYPING_CLIP } from '@/lib/sara-portrait'

import { SARA_PORTRAIT_SRC } from '../../../model/portrait'
import { prefersReducedCascadeMotion } from '../ChatLeadIn'
import styles from './ChatWaitStage.module.css'
import { stageClipSource } from './stage-clips'

/** Up to the right while she thinks, to the left at the step she works on (seen from the reader), down at
 * the keys while she writes the answer. */
export type StageGaze = 'up' | 'left' | 'keys'

const CLIPS = { up: SARA_THINKING_CLIP, left: SARA_LOOKING_CLIP, keys: SARA_TYPING_CLIP } as const
const GAZES = ['up', 'left', 'keys'] as const
/** Longer than the way back of either clip. A busy phone may never report the end of a clip. */
const WAY_BACK_LIMIT_MS = 900
/**
 * She holds a look quietly. Now and then a short scene is cut in: a blink, a look at the reader. The
 * pauses are drawn anew every time, so that it never becomes a beat.
 */
const PAUSE = { blink: [1500, 4500], glance: [10000, 16000], move: [15000, 25000] } as const

const drawn = ([least, most]: readonly [number, number]) =>
  Date.now() + least + Math.random() * (most - least)

const CLIP_SIZE = 240
/** Shorter than the spare frames that lie before every part of a clip. */
const FADE_MS = 200

interface Turn {
  gaze: StageGaze
  leaving: boolean
  /** The scene she is in, besides holding her look. */
  scene: { kind: 'blink' | 'glance' | 'move'; to: number } | null
  next: { blink: number; glance: number; move: number }
  /** The blink before: the same one never comes twice in a row. */
  lastBlink: number
}

/**
 * SARA in the middle of the stage: her portrait, and over it the clip of where she looks. Every clip
 * starts and ends on the portrait's look in the portrait's framing, so no change is a cut. She holds a
 * look for as long as `gaze` stays, looks back at the reader, and only then looks somewhere else.
 */
export function StagePortrait({ gaze }: { gaze: StageGaze | null }) {
  const t = useTranslations('chat')
  const clips = useRef<Record<StageGaze, HTMLVideoElement | null>>({
    up: null,
    left: null,
    keys: null,
  })
  const fadeRef = useRef<HTMLCanvasElement>(null)
  const wanted = useRef<StageGaze | null>(null)
  const active = useRef<Turn | null>(null)
  // Chosen once: another source would restart a clip that plays.
  const [sources] = useState(() => ({
    up: stageClipSource(CLIPS.up.src),
    left: stageClipSource(CLIPS.left.src),
    keys: stageClipSource(CLIPS.keys.src),
  }))
  const [cover, setCover] = useState<`${StageGaze}-${'clip' | 'still'}` | null>(null)

  /** To another place in the clip: the picture before fades out over it, so no jump is seen. */
  const jump = useCallback((clip: HTMLVideoElement, to: number) => {
    const canvas = fadeRef.current
    const brush = canvas?.getContext('2d')
    if (canvas?.animate && brush && clip.readyState >= 2) {
      brush.drawImage(clip, 0, 0, CLIP_SIZE, CLIP_SIZE)
      canvas.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: FADE_MS - 40,
        delay: 40,
        easing: 'ease-in-out',
        fill: 'backwards',
      })
    }
    // Into the spare frames before it, so the fade is over when the movement begins.
    clip.currentTime = to - FADE_MS / 1000
  }, [])

  const look = useCallback((next: StageGaze | null) => {
    active.current = null
    const clip = next ? clips.current[next] : null
    if (!next || !clip) return setCover(null)
    if (prefersReducedCascadeMotion()) return setCover(`${next}-still`)
    const turn: Turn = {
      gaze: next,
      leaving: false,
      scene: null,
      next: { blink: drawn(PAUSE.blink), glance: drawn(PAUSE.glance), move: drawn(PAUSE.move) },
      lastBlink: -1,
    }
    active.current = turn
    // React does not write the attribute, and a phone only starts a clip on its own when it is muted.
    clip.muted = true
    clip.currentTime = 0
    clip.play().then(
      () => active.current === turn && setCover(`${next}-clip`),
      () => {
        // A phone in low power mode starts no clip: the same look as a picture.
        if (active.current !== turn) return
        active.current = null
        setCover(`${next}-still`)
      }
    )
  }, [])

  useEffect(() => {
    wanted.current = gaze
    const now = active.current
    if (!now) return look(gaze)
    if (now.gaze === gaze || now.leaving) return
    const clip = clips.current[now.gaze]
    if (now.gaze === 'keys') return look(gaze)
    // Also before she writes: she looks up at the reader first, and the typing begins from there.
    const { faces, backFrom } = CLIPS[now.gaze]
    // She looks at the reader already: from here she can look anywhere.
    if (now.scene?.kind === 'glance' && clip) {
      if (clip.currentTime >= faces.from && clip.currentTime < faces.to) return look(gaze)
    }
    now.leaving = true
    if (clip) jump(clip, backFrom)
    window.setTimeout(() => active.current === now && look(wanted.current), WAY_BACK_LIMIT_MS)
  }, [gaze, jump, look])

  useEffect(
    () => () => {
      active.current = null
    },
    []
  )

  useEffect(() => {
    if (!gaze) return
    let frame = 0
    const hold = () => {
      frame = requestAnimationFrame(hold)
      const now = active.current
      const clip = now && !now.leaving ? clips.current[now.gaze] : null
      if (!now || !clip) return
      if (now.gaze === 'keys') {
        if (clip.currentTime >= CLIPS.keys.holdTo) clip.currentTime = CLIPS.keys.holdFrom
        return
      }
      const { holdFrom, holdTo, blinks, glance, move } = CLIPS[now.gaze]
      if (clip.currentTime < (now.scene?.to ?? holdTo)) return
      if (now.scene) {
        // A scene ends on the picture the hold begins with.
        clip.currentTime = holdFrom
        if (now.scene.kind === 'glance') now.next.glance = drawn(PAUSE.glance)
        if (now.scene.kind === 'move') now.next.move = drawn(PAUSE.move)
        now.next.blink = drawn(PAUSE.blink)
        now.scene = null
        return
      }
      // The hold is back on its first picture: here a scene can be cut in without a seam.
      const start = (kind: 'blink' | 'glance' | 'move', part: { from: number; to: number }) => {
        now.scene = { kind, to: part.to }
        clip.currentTime = part.from
      }
      const time = Date.now()
      if (time > now.next.glance) start('glance', glance)
      else if (time > now.next.move) start('move', move)
      else if (time > now.next.blink) {
        const others = blinks.map((_, index) => index).filter((index) => index !== now.lastBlink)
        now.lastBlink = others[Math.floor(Math.random() * others.length)] ?? 0
        start('blink', blinks[now.lastBlink] ?? blinks[0])
      } else clip.currentTime = holdFrom
    }
    frame = requestAnimationFrame(hold)
    return () => cancelAnimationFrame(frame)
  }, [gaze])

  return (
    <span
      className={styles.portrait}
      data-chat-wait-portrait=""
      data-chat-wait-gaze={gaze ?? undefined}
    >
      <Avatar
        size="stage"
        variant="ghost"
        decorative
        name={t('turn.agentLabel')}
        src={SARA_PORTRAIT_SRC ?? undefined}
      />
      {GAZES.map((name) => (
        <img
          key={`${name}-still`}
          className={styles.look}
          src={CLIPS[name].still}
          alt=""
          data-shown={cover === `${name}-still` || undefined}
        />
      ))}
      {GAZES.map((name) => (
        <video
          key={`${name}-clip`}
          ref={(element) => {
            clips.current[name] = element
          }}
          className={styles.look}
          src={sources[name]}
          data-clip={name}
          muted
          playsInline
          preload="auto"
          disablePictureInPicture
          tabIndex={-1}
          data-shown={cover === `${name}-clip` || undefined}
          onEnded={() => active.current?.gaze === name && look(wanted.current)}
        />
      ))}
      <canvas ref={fadeRef} className={styles.look} width={CLIP_SIZE} height={CLIP_SIZE} />
    </span>
  )
}
