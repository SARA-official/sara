/**
 * Scroll suppression.
 *
 * The rule is small and entirely testable without a layout engine: the surface follows the tail
 * while the reader is at the tail, and stops the moment they are not. Scrolling up is a decision,
 * and a new chunk of text is not permission to undo it.
 */

import { act, renderHook } from '@testing-library/react'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import {
  AUTO_FOLLOW_THRESHOLD_PX,
  distanceFromBottom,
  isAtBottom,
  JUMP_OFFER_THRESHOLD_PX,
  nextFollowState,
  shouldOfferJump,
  useAutoFollow,
} from '../use-auto-follow'

const atTail = { scrollTop: 900, clientHeight: 600, scrollHeight: 1500 }
const scrolledUp = { scrollTop: 200, clientHeight: 600, scrollHeight: 1500 }
const justAboveTail = {
  scrollTop: 900 - AUTO_FOLLOW_THRESHOLD_PX,
  clientHeight: 600,
  scrollHeight: 1500,
}

describe('jump-to-latest offer', () => {
  it('is never offered when the conversation fits the pane', () => {
    expect(shouldOfferJump({ scrollTop: 0, clientHeight: 2000, scrollHeight: 2000 })).toBe(false)
    expect(shouldOfferJump({ scrollTop: 0, clientHeight: 1000, scrollHeight: 1100 })).toBe(false)
  })

  it('is offered only when scrollable and further than the threshold from the tail', () => {
    expect(shouldOfferJump(scrolledUp)).toBe(true)
    expect(shouldOfferJump(atTail)).toBe(false)
    expect(shouldOfferJump({ ...atTail, scrollTop: atTail.scrollTop - JUMP_OFFER_THRESHOLD_PX })).toBe(false)
    expect(shouldOfferJump({ ...atTail, scrollTop: atTail.scrollTop - JUMP_OFFER_THRESHOLD_PX - 1 })).toBe(true)
  })
})

describe('auto-follow suppression', () => {
  it('measures the distance from the bottom', () => {
    expect(distanceFromBottom(atTail)).toBe(0)
    expect(distanceFromBottom(scrolledUp)).toBe(700)
  })

  it('treats a short slack above the tail as still at the tail', () => {
    expect(isAtBottom(atTail)).toBe(true)
    expect(isAtBottom(justAboveTail)).toBe(true)
    expect(isAtBottom({ ...justAboveTail, scrollTop: justAboveTail.scrollTop - 1 })).toBe(false)
  })

  it('follows at the tail and suppresses following once the reader scrolls up', () => {
    expect(nextFollowState(atTail)).toBe(true)
    expect(nextFollowState(scrolledUp)).toBe(false)
  })

  it('resumes following only by returning to the tail, never because content grew', () => {
    const grewWhileScrolledUp = { ...scrolledUp, scrollHeight: 4000 }
    expect(nextFollowState(grewWhileScrolledUp)).toBe(false)

    const returned = { scrollTop: 3400, clientHeight: 600, scrollHeight: 4000 }
    expect(nextFollowState(returned)).toBe(true)
  })

  it('honours a caller-supplied threshold', () => {
    expect(nextFollowState(scrolledUp, 1000)).toBe(true)
    expect(nextFollowState(atTail, 0)).toBe(true)
  })
})

describe('what the view tells about its place', () => {
  function mount(top: number) {
    const owner = document.createElement('div')
    owner.setAttribute('data-sara-scroll-owner', 'split-primary')
    let height = 3000
    Object.defineProperty(owner, 'scrollHeight', { get: () => height, configurable: true })
    Object.defineProperty(owner, 'clientHeight', { value: 600, configurable: true })
    const anchor = document.createElement('div')
    owner.append(anchor)
    document.body.append(owner)
    const onReading = vi.fn()
    const view = renderHook(
      (keys: { tailKey: string; jumpKey?: string; revealKey?: string | null }) =>
        useAutoFollow({ anchorRef: { current: anchor }, isStreaming: false, onReading, ...keys }),
      { initialProps: { tailKey: '1' } as { tailKey: string; jumpKey?: string; revealKey?: string | null } }
    )
    const scrollTo = (next: number) => {
      owner.scrollTop = next
      act(() => owner.dispatchEvent(new Event('scroll')))
    }
    scrollTo(top)
    return { owner, anchor, onReading, scrollTo, view, grow: (next: number) => { height = next } }
  }

  it('says whose move it was: the reader’s, its own, or the browser keeping the place', () => {
    const { owner, onReading, scrollTo, grow } = mount(1000)
    expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ by: 'reader', scrollTop: 1000 }))
    // Something above the reader grew by 200: the browser moves the offset by the same.
    grow(3200)
    scrollTo(1200)
    expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ by: 'view', scrollTop: 1200 }))
    scrollTo(1100)
    expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ by: 'reader' }))
    owner.remove()
  })

  it('knows an answer that came below the reader, and goes to its beginning first', () => {
    const { owner, anchor, view } = mount(200)
    const answer = document.createElement('article')
    answer.dataset.saraChatMessage = 'a1'
    answer.getBoundingClientRect = () => ({ top: 1500 - owner.scrollTop }) as DOMRect
    anchor.append(answer)
    act(() => view.rerender({ tailKey: '2', revealKey: 'a1' }))
    expect(view.result.current).toMatchObject({ hasUnseenAnswer: true, hasUnseenTail: true })
    expect(owner.scrollTop).toBe(200)
    act(() => view.result.current.scrollToLatest())
    expect(owner.scrollTop).toBe(1476)
    expect(view.result.current.hasUnseenAnswer).toBe(false)
    act(() => view.result.current.scrollToLatest())
    expect(owner.scrollTop).toBe(3000)
    owner.remove()
  })

  it('tells when it stops at the beginning of an answer that goes on below', () => {
    const { owner, anchor, onReading, scrollTo, view } = mount(2400)
    scrollTo(2399)
    const answer = document.createElement('article')
    answer.dataset.saraChatMessage = 'a1'
    answer.getBoundingClientRect = () => ({ top: 1500 - owner.scrollTop }) as DOMRect
    anchor.append(answer)
    act(() => view.rerender({ tailKey: '2', revealKey: 'a1' }))
    expect(onReading).toHaveBeenLastCalledWith(
      expect.objectContaining({ by: 'view', scrollTop: 1476, answerBegins: true })
    )
    owner.remove()
  })

  it('goes to the beginning of an answer again when the phone’s own scroll dropped that move', () => {
    const { owner, anchor, scrollTo, view, grow } = mount(2400)
    scrollTo(2399)
    const answer = document.createElement('article')
    answer.dataset.saraChatMessage = 'a1'
    answer.getBoundingClientRect = () => ({ top: 3000 - owner.scrollTop }) as DOMRect
    anchor.append(answer)
    // A long answer in one piece, while the spring at the end of the conversation still runs out.
    grow(5000)
    act(() => view.rerender({ tailKey: '2', revealKey: 'a1' }))
    expect(owner.scrollTop).toBe(2976)
    for (const spring of [2440, 2410, 2399]) {
      scrollTo(spring)
      expect(owner.scrollTop).toBe(2976)
    }
    // With a finger the reader may go back to the very same place and stays there.
    act(() => owner.dispatchEvent(new Event('touchstart')))
    scrollTo(2399)
    expect(owner.scrollTop).toBe(2399)
    act(() => view.rerender({ tailKey: '3', revealKey: 'a1' }))
    expect(owner.scrollTop).toBe(2399)
    owner.remove()
  })
})

/**
 * The reader's own turn.
 *
 * Following is otherwise gated on `isStreaming`, and at the instant of a send the phase is still
 * `idle` — the stream has not been requested yet. Without this the message the reader just wrote
 * could be appended below the fold and stay there for the whole pre-flight window, which measured
 * 4-8s against dev-preview.
 *
 * jsdom has no layout engine, so `scrollHeight`/`clientHeight` are defined on the owner directly;
 * what is under test is which effect assigns `scrollTop`, not how a browser computes a box.
 */
describe('bringing the reader own turn into view', () => {
  function mountOwner() {
    const owner = document.createElement('div')
    owner.setAttribute('data-sara-scroll-owner', 'split-primary')
    Object.defineProperty(owner, 'scrollHeight', { value: 1500, configurable: true })
    Object.defineProperty(owner, 'clientHeight', { value: 600, configurable: true })
    const anchor = document.createElement('div')
    owner.appendChild(anchor)
    document.body.appendChild(owner)
    const ref = createRef<HTMLElement>()
    ;(ref as { current: HTMLElement | null }).current = anchor
    return { owner, ref }
  }

  it('scrolls to the tail when a turn of the reader own appears, with no stream open', () => {
    const { owner, ref } = mountOwner()

    const { rerender } = renderHook(
      ({ jumpKey }: { jumpKey: string | null }) =>
        useAutoFollow({ anchorRef: ref, isStreaming: false, tailKey: '0:0:0', jumpKey }),
      { initialProps: { jumpKey: null as string | null } }
    )
    owner.scrollTop = 0

    act(() => rerender({ jumpKey: 'user-turn-1' }))

    expect(owner.scrollTop).toBe(1500)
    owner.remove()
  })

  /** A reader far above the end; returns how to add the newest turn. */
  function scrolledUp() {
    const { owner, ref } = mountOwner()
    type Keys = { jumpKey: string | null; ownSend?: { turnId: string; nth: number } | null; jumpIsQuiet?: boolean }
    const { result, rerender } = renderHook(
      (keys: Keys) => useAutoFollow({ anchorRef: ref, isStreaming: false, tailKey: '0:0:0', ...keys }),
      { initialProps: { jumpKey: 'user-turn-0' } as Keys }
    )
    const scrollTo = (top: number) => {
      owner.scrollTop = top
      act(() => owner.dispatchEvent(new Event('scroll')))
    }
    scrollTo(200)
    return { owner, result, scrollTo, newest: (keys: Keys) => act(() => rerender(keys)) }
  }

  it('brings a message the reader sends here into view, wherever they had scrolled to', () => {
    const { owner, result, scrollTo, newest } = scrolledUp()
    const ownSend = { turnId: 'pending-k1', nth: 1 }
    // The press of Send is known before its row is there: nothing moves yet.
    newest({ jumpKey: 'user-turn-0', ownSend })
    expect(owner.scrollTop).toBe(200)
    newest({ jumpKey: 'pending-k1', ownSend })
    expect(owner.scrollTop).toBe(1500)
    expect(result.current.isFollowing).toBe(true)

    // Once: the saved row in its place, or its first row coming back, moves nobody any more.
    scrollTo(200)
    newest({ jumpKey: 'saved-1', ownSend })
    newest({ jumpKey: 'pending-k1', ownSend })
    expect(owner.scrollTop).toBe(200)

    // The same message tried again is another press of Send.
    newest({ jumpKey: 'saved-1', ownSend: { turnId: 'pending-k1', nth: 2 } })
    newest({ jumpKey: 'pending-k1', ownSend: { turnId: 'pending-k1', nth: 2 } })
    expect(owner.scrollTop).toBe(1500)
    owner.remove()
  })

  it('stays in the middle of an answer until the row of the sent message is there', () => {
    const { owner, ref } = mountOwner()
    const answer = document.createElement('article')
    answer.dataset.saraChatMessage = 'a1'
    answer.getBoundingClientRect = () => ({ top: 324 - owner.scrollTop }) as DOMRect
    ref.current!.append(answer)
    type Keys = { jumpKey: string; ownSend?: { turnId: string; nth: number } }
    const { rerender } = renderHook(
      (keys: Keys) => useAutoFollow({ anchorRef: ref, isStreaming: false, tailKey: '0', revealKey: 'a1', ...keys }),
      { initialProps: { jumpKey: 'u1' } as Keys }
    )
    expect(owner.scrollTop).toBe(300)
    owner.scrollTop = 600
    act(() => owner.dispatchEvent(new Event('scroll')))
    act(() => rerender({ jumpKey: 'u1', ownSend: { turnId: 'pending-k1', nth: 1 } }))
    expect(owner.scrollTop).toBe(600)
    const question = document.createElement('article')
    question.dataset.saraChatMessage = 'pending-k1'
    ref.current!.append(question)
    act(() => rerender({ jumpKey: 'pending-k1', ownSend: { turnId: 'pending-k1', nth: 1 } }))
    expect(owner.scrollTop).toBe(1500)
    owner.remove()
  })

  it('leaves a reader who has scrolled up where they are when a turn comes from elsewhere or by itself', () => {
    const { owner, newest } = scrolledUp()
    // Another tab or device.
    newest({ jumpKey: 'user-turn-1' })
    expect(owner.scrollTop).toBe(200)
    // A message that waited for its turn, after one that was sent here.
    newest({ jumpKey: 'pending-k2', jumpIsQuiet: true, ownSend: { turnId: 'pending-k1', nth: 1 } })
    expect(owner.scrollTop).toBe(200)
    owner.remove()
  })

  it('does not pull a reader back on a later tail render after scrolling up', () => {
    const { owner, ref } = mountOwner()

    const { rerender } = renderHook(
      ({ tailKey }: { tailKey: string }) =>
        useAutoFollow({ anchorRef: ref, isStreaming: false, tailKey, jumpKey: 'user-turn-1' }),
      { initialProps: { tailKey: '1:0:0' } }
    )
    owner.scrollTop = 300
    act(() => owner.dispatchEvent(new Event('scroll')))

    act(() => rerender({ tailKey: '1:0:1' }))

    /* Later rendering respects the user scroll, even if another row's layout changes. */
    expect(owner.scrollTop).toBe(300)
    owner.remove()
  })
})

describe('showing a new answer from its beginning (decided 2026-12-29, replaces 5.61)', () => {
  function mountOwner() {
    const owner = document.createElement('div')
    owner.setAttribute('data-sara-scroll-owner', 'split-primary')
    Object.defineProperty(owner, 'scrollHeight', { value: 1500, configurable: true })
    Object.defineProperty(owner, 'clientHeight', { value: 600, configurable: true })
    const anchor = document.createElement('div')
    owner.appendChild(anchor)
    document.body.appendChild(owner)
    const ref = createRef<HTMLElement>()
    ;(ref as { current: HTMLElement | null }).current = anchor
    return { anchor, owner, ref }
  }

  /** jsdom has no layout: the row stands `top` px below the start of the conversation. */
  function placeAt(row: HTMLElement, owner: HTMLElement, top: number) {
    row.getBoundingClientRect = () => ({ top: top - owner.scrollTop }) as DOMRect
  }

  it('stops at the first line of an answer that is longer than the pane', () => {
    const { anchor, owner, ref } = mountOwner()
    const row = document.createElement('div')
    row.dataset.saraChatLeadIn = 'true'
    anchor.appendChild(row)
    placeAt(row, owner, 700)
    const grow = (height: number) =>
      Object.defineProperty(owner, 'scrollHeight', { value: height, configurable: true })
    const { result, rerender } = renderHook(
      ({ tailKey }: { tailKey: string }) => useAutoFollow({ anchorRef: ref, isStreaming: true, tailKey }),
      { initialProps: { tailKey: '1:0:0' } }
    )
    row.dataset.answerVisible = 'true'
    grow(1200)
    act(() => rerender({ tailKey: '1:10:0' }))
    // The very end; a browser stops at 600.
    expect(owner.scrollTop).toBe(1200)
    grow(2400)
    act(() => rerender({ tailKey: '1:900:0' }))
    expect(owner.scrollTop).toBe(676)
    act(() => owner.dispatchEvent(new Event('scroll')))
    expect(result.current.isFollowing).toBe(false)
    expect(result.current.hasUnseenTail).toBe(true)

    act(() => result.current.scrollToLatest())
    expect(owner.scrollTop).toBe(2400)
    grow(2600)
    act(() => rerender({ tailKey: '1:1000:0' }))
    expect(owner.scrollTop).toBe(2600)
    owner.remove()
  })

  it('keeps following for a reader who scrolled to the bottom', () => {
    const { anchor, owner, ref } = mountOwner()
    const row = document.createElement('div')
    row.dataset.saraChatLeadIn = 'true'
    row.dataset.answerVisible = 'true'
    anchor.appendChild(row)
    placeAt(row, owner, 300)
    const { rerender } = renderHook(
      ({ tailKey }: { tailKey: string }) => useAutoFollow({ anchorRef: ref, isStreaming: true, tailKey }),
      { initialProps: { tailKey: '1:900:0' } }
    )
    expect(owner.scrollTop).toBe(276)
    owner.scrollTop = 900
    act(() => owner.dispatchEvent(new Event('scroll')))
    Object.defineProperty(owner, 'scrollHeight', { value: 1700, configurable: true })
    act(() => rerender({ tailKey: '1:1000:0' }))
    expect(owner.scrollTop).toBe(1700)
    owner.remove()
  })

  it('brings the next message of the reader into view after an answer shown from its beginning', () => {
    const { anchor, owner, ref } = mountOwner()
    const answer = document.createElement('article')
    answer.dataset.saraChatMessage = 'assistant-turn-1'
    anchor.appendChild(answer)
    placeAt(answer, owner, 300)
    const { rerender } = renderHook(
      (keys: { jumpKey: string; revealKey: string | null }) =>
        useAutoFollow({ anchorRef: ref, isStreaming: false, tailKey: '1:0:0', ...keys }),
      { initialProps: { jumpKey: 'user-turn-1', revealKey: 'assistant-turn-1' as string | null } }
    )
    expect(owner.scrollTop).toBe(276)
    const question = document.createElement('article')
    question.dataset.saraChatMessage = 'user-turn-2'
    anchor.appendChild(question)
    act(() => rerender({ jumpKey: 'user-turn-2', revealKey: 'assistant-turn-1' }))
    expect(owner.scrollTop).toBe(1500)
    owner.remove()
  })

  it('stays at the beginning of an answer when a message that waited goes out by itself', () => {
    const { anchor, owner, ref } = mountOwner()
    const answer = document.createElement('article')
    answer.dataset.saraChatMessage = 'assistant-turn-1'
    anchor.appendChild(answer)
    placeAt(answer, owner, 300)
    type Keys = { jumpKey: string; jumpIsQuiet?: boolean; revealKey?: string | null; tailKey?: string }
    const { result, rerender } = renderHook(
      (keys: Keys) =>
        useAutoFollow({ anchorRef: ref, isStreaming: false, tailKey: '1:0:0', revealKey: 'assistant-turn-1', ...keys }),
      { initialProps: { jumpKey: 'user-turn-1' } as Keys }
    )
    expect(owner.scrollTop).toBe(276)
    const question = document.createElement('article')
    question.dataset.saraChatMessage = 'pending-k1'
    anchor.appendChild(question)
    act(() => rerender({ jumpKey: 'pending-k1', jumpIsQuiet: true, revealKey: null }))
    expect(owner.scrollTop).toBe(276)

    // Its answer does not pull them on either: the arrow tells them about it.
    const next = document.createElement('article')
    next.dataset.saraChatMessage = 'assistant-turn-2'
    anchor.appendChild(next)
    placeAt(next, owner, 1200)
    act(() => rerender({ jumpKey: 'saved-k1', jumpIsQuiet: true, revealKey: 'assistant-turn-2', tailKey: '2:0:0' }))
    expect(owner.scrollTop).toBe(276)
    expect(result.current.hasUnseenAnswer).toBe(true)
    owner.remove()
  })

  it('reveals the persisted turn and never scrolls outer ancestors', () => {
    const { anchor, owner, ref } = mountOwner()
    const assistant = document.createElement('article')
    assistant.dataset.saraChatMessage = 'assistant-turn-1'
    placeAt(assistant, owner, 500)
    assistant.scrollIntoView = vi.fn(() => {
      owner.scrollTop = 500
    })
    anchor.appendChild(assistant)

    const { result, rerender } = renderHook(
      ({ revealKey, tailKey }: { revealKey: string | null; tailKey: string }) =>
        useAutoFollow({
          anchorRef: ref,
          isStreaming: false,
          tailKey,
          revealKey,
        }),
      { initialProps: { revealKey: null as string | null, tailKey: '1:0:0' } }
    )

    act(() => rerender({ revealKey: 'assistant-turn-1', tailKey: '2:0:0' }))

    expect(assistant.scrollIntoView).not.toHaveBeenCalled()
    expect(owner.scrollTop).toBe(476)
    expect(result.current.isFollowing).toBe(false)
    expect(result.current.hasUnseenTail).toBe(true)

    act(() => rerender({ revealKey: 'assistant-turn-1', tailKey: '2:0:1' }))
    expect(assistant.scrollIntoView).not.toHaveBeenCalled()
    expect(owner.scrollTop).toBe(476)
    owner.remove()
  })

  it('waits for message reconciliation before revealing the known persisted id', () => {
    const { anchor, owner, ref } = mountOwner()
    const { rerender } = renderHook(
      ({ tailKey }: { tailKey: string }) =>
        useAutoFollow({
          anchorRef: ref,
          isStreaming: false,
          tailKey,
          revealKey: 'assistant-turn-1',
        }),
      { initialProps: { tailKey: '1:0:0' } }
    )
    const assistant = document.createElement('article')
    assistant.dataset.saraChatMessage = 'assistant-turn-1'
    assistant.scrollIntoView = vi.fn()
    placeAt(assistant, owner, 500)
    anchor.appendChild(assistant)

    act(() => rerender({ tailKey: '2:0:0' }))

    expect(assistant.scrollIntoView).not.toHaveBeenCalled()
    expect(owner.scrollTop).toBe(476)
    owner.remove()
  })

  it('does not reveal a persisted answer after the reader has scrolled up', () => {
    const { anchor, owner, ref } = mountOwner()
    const assistant = document.createElement('article')
    assistant.dataset.saraChatMessage = 'assistant-turn-1'
    assistant.scrollIntoView = vi.fn()
    anchor.appendChild(assistant)

    const { rerender } = renderHook(
      ({ revealKey }: { revealKey: string | null }) =>
        useAutoFollow({
          anchorRef: ref,
          isStreaming: false,
          tailKey: '2:0:0',
          revealKey,
        }),
      { initialProps: { revealKey: null as string | null } }
    )

    owner.scrollTop = 200
    act(() => owner.dispatchEvent(new Event('scroll')))
    act(() => rerender({ revealKey: 'assistant-turn-1' }))

    expect(assistant.scrollIntoView).not.toHaveBeenCalled()
    expect(owner.scrollTop).toBe(200)
    owner.remove()
  })
})


it('anchors growth after three seconds, then respects a user scroll-up during later resize', () => {
 const callbacks:Array<ResizeObserverCallback>=[]
 vi.stubGlobal('ResizeObserver',class {
  constructor(callback:ResizeObserverCallback){callbacks.push(callback)}
  observe(){} disconnect(){} unobserve(){}
 })
 vi.useFakeTimers()
 const owner=document.createElement('div')
 owner.setAttribute('data-sara-scroll-owner','split-primary')
 Object.defineProperty(owner,'scrollHeight',{value:1500,configurable:true})
 Object.defineProperty(owner,'clientHeight',{value:600,configurable:true})
 const anchor=document.createElement('div');owner.append(anchor);document.body.append(owner)
 const ref={current:anchor}
 const view=renderHook(()=>useAutoFollow({anchorRef:ref,isStreaming:false,tailKey:'cached'}))
 expect(owner.scrollTop).toBe(1500)
 act(()=>vi.advanceTimersByTime(4000))
 Object.defineProperty(owner,'scrollHeight',{value:1820,configurable:true})
 act(()=>callbacks.forEach(callback=>callback([],{} as ResizeObserver)))
 expect(owner.scrollTop).toBe(1820)
 owner.scrollTop=200
 act(()=>owner.dispatchEvent(new Event('scroll')))
 Object.defineProperty(owner,'scrollHeight',{value:2140,configurable:true})
 act(()=>callbacks.forEach(callback=>callback([],{} as ResizeObserver)))
 expect(owner.scrollTop).toBe(200)
 expect(view.result.current.isFollowing).toBe(false)
 view.unmount();owner.remove();vi.useRealTimers();vi.unstubAllGlobals()
})
