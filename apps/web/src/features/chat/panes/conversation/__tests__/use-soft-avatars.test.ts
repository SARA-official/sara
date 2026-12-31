import { act, renderHook } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { AVATAR_LINE_PX, avatarLeaving, useSoftAvatars } from '../use-soft-avatars'

const css = (name: string) => readFileSync(join(__dirname, '..', name), 'utf8')

describe('avatarLeaving', () => {
  it('is 0 in the top line and below it, and 1 once the avatar has left it by its own height', () => {
    expect(avatarLeaving(12, 32, 12)).toBe(0)
    expect(avatarLeaving(200, 32, 12)).toBe(0)
    expect(avatarLeaving(11.7, 32, 12)).toBe(0)
    expect(avatarLeaving(-4, 32, 12)).toBe(0.5)
    expect(avatarLeaving(-400, 32, 12)).toBe(1)
  })
})

describe('useSoftAvatars', () => {
  function mount(tops: number[]) {
    const owner = document.createElement('div')
    owner.setAttribute('data-sara-scroll-owner', 'split-primary')
    owner.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    const pane = document.createElement('div')
    const place = { shift: 0 }
    const faces = tops.map((top) => {
      const slot = document.createElement('span')
      slot.dataset.chatAvatarSlot = ''
      slot.getBoundingClientRect = () => ({ top: top - place.shift, height: 32 }) as DOMRect
      const face = document.createElement('span')
      slot.append(face)
      pane.append(slot)
      return face
    })
    owner.append(pane)
    document.body.append(owner)
    renderHook(() => useSoftAvatars({ current: pane }, 'a'))
    const scrollTo = (shift: number) => {
      place.shift = shift
      act(() => owner.dispatchEvent(new Event('scroll')))
    }
    return { faces, scrollTo, owner }
  }

  it('lets only the leaving avatar step back, and brings it back whole', () => {
    const { faces, scrollTo, owner } = mount([AVATAR_LINE_PX, 300, 900])
    expect(faces.map((face) => face.style.opacity)).toEqual(['', '', ''])
    scrollTo(16)
    expect(faces[0]!.style.opacity).toBe('0.5')
    expect(faces[0]!.style.transform).toContain('scale(0.825)')
    expect(faces[1]!.style.opacity).toBe('')
    // A jump far away leaves none of them half gone.
    scrollTo(-2000)
    expect(faces.map((face) => face.style.opacity)).toEqual(['', '', ''])
    owner.remove()
  })
})

describe('the avatar column', () => {
  it('sticks to the top line in the saved message and in the waiting row', () => {
    for (const [name, rule] of [['MessageTurn.module.css', 'avatarSlot'], ['ChatLeadIn.module.css', 'portrait']] as const) {
      expect(css(name)).toMatch(new RegExp(`\\.${rule}\\s*\\{[^}]*position:\\s*sticky;[^}]*top:\\s*var\\(--sara-space-3\\)`, 's'))
    }
  })

  it('grows with the phone up to 32px and stays 26px elsewhere', () => {
    const pane = css('ConversationPane.module.css')
    expect(pane).toContain('--chat-avatar-size: var(--sara-control-height-2xs)')
    expect(pane).toContain('--chat-avatar-size: clamp(26px, 7.3vw, 32px)')
  })
})
