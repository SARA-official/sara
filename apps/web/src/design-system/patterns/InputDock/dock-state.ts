'use client'

/**
 * Whether the docked field is there or only its handle (decided 2026-12-29). Decided by the place in the
 * page, never by the direction of a scroll:
 *
 * - at rest, where the page rests, the field is there;
 * - once the reader has scrolled away from there, in either direction, only the handle is;
 * - what the reader does by hand counts more: opened it stays while scrolling, wiped away it stays away.
 *   Both end when the page comes to rest again;
 * - while something is in the field, or somebody writes in it, it always stays;
 * - a move of the page itself (following an answer, a jump) is not the reader's scrolling.
 *
 * Nothing here is remembered across visits.
 */

import { useState, useSyncExternalStore } from 'react'

/** The page is at rest within this distance of its end (or its top). */
export const DOCK_REST_PX = 8
/** The reader has scrolled away after this distance, in one direction or the other. */
export const DOCK_AWAY_PX = 24
/** How long a smooth move of the page takes at most. */
export const DOCK_VIEW_MOVE_MS = 900

/** Where the page rests: a conversation at its end, a page that opens at its top at both ends. */
export type InputDockRest = 'end' | 'both-ends'

export interface InputDockState {
  /** Only the handle is there. */
  away: boolean
  /** What the reader decided by hand, until the page rests again. */
  hand: 'open' | 'away' | null
  atRest: boolean
  /** The reader's scrolling is measured from here. */
  from: number
  top: number
  /** Text or files are in the field. */
  holds: boolean
  /** The field has the focus. */
  writing: boolean
}

export type InputDockEvent =
  | { type: 'read'; top: number; atRest: boolean; by: 'reader' | 'view' }
  | { type: 'give-way' }
  | { type: 'hand'; away: boolean }
  | { type: 'holds'; on: boolean }
  | { type: 'writing'; on: boolean }
  | { type: 'reset' }

export const INITIAL_INPUT_DOCK: InputDockState = {
  away: false,
  hand: null,
  atRest: true,
  from: 0,
  top: 0,
  holds: false,
  writing: false,
}

const stays = (state: InputDockState) => state.holds || state.writing || state.hand === 'open'

/** Text arrives in the field, or somebody writes in it: the field is there, whatever was wiped away. */
const shown = (state: InputDockState): InputDockState => ({
  ...state,
  away: false,
  hand: state.hand === 'away' ? null : state.hand,
})

export function reduceInputDock(state: InputDockState, event: InputDockEvent): InputDockState {
  switch (event.type) {
    case 'read': {
      const { top, atRest, by } = event
      const next = { ...state, top, atRest }
      if (atRest) {
        next.from = top
        // Arriving counts, not being there: wiped away at the end it stays away at the end.
        if (!state.atRest) return { ...next, away: false, hand: null }
        return next
      }
      if (by === 'view') return { ...next, from: top }
      if (Math.abs(top - state.from) <= DOCK_AWAY_PX) return next
      return { ...next, from: top, away: state.away || !stays(state) }
    }
    case 'give-way':
      return state.atRest || stays(state) ? state : { ...state, away: true }
    case 'hand':
      return { ...state, away: event.away, hand: event.away ? 'away' : 'open', from: state.top }
    case 'holds':
      if (event.on === state.holds) return state
      return event.on ? shown({ ...state, holds: true }) : { ...state, holds: false }
    case 'writing':
      if (event.on === state.writing) return state
      return event.on ? shown({ ...state, writing: true }) : { ...state, writing: false }
    case 'reset':
      // The page has told by now where it stands; only what was decided before is forgotten.
      return { ...state, away: false, hand: null, from: state.top }
  }
}

export interface ScrollBox {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
}

export function restsThere(box: ScrollBox, rest: InputDockRest): boolean {
  if (box.scrollHeight - box.scrollTop - box.clientHeight <= DOCK_REST_PX) return true
  return rest === 'both-ends' && box.scrollTop <= DOCK_REST_PX
}

/** One dock of one page. The page tells it where it stands; the dock never scrolls anything. */
export interface InputDockController {
  getState: () => InputDockState
  subscribe: (listener: () => void) => () => void
  /** For `onScroll` of the page: the reader's scrolling, unless the page announced a move of its own. */
  read: (box: ScrollBox, by?: 'reader' | 'view') => void
  /** The page is about to move by itself (a jump to a section): its scroll events are not the reader's. */
  viewMoves: (ms?: number) => void
  /** Something long came that is to be read now: the field makes room, unless it has to stay. */
  giveWay: () => void
  byHand: (away: boolean) => void
  holds: (on: boolean) => void
  writing: (on: boolean) => void
  /** Another page or conversation begins. */
  reset: () => void
}

export function createInputDock(rest: InputDockRest): InputDockController {
  let state = INITIAL_INPUT_DOCK
  let movesUntil = 0
  const listeners = new Set<() => void>()
  const send = (event: InputDockEvent) => {
    const before = state
    state = reduceInputDock(state, event)
    // A scroll event that changes nothing on screen renders nothing.
    if (before.away === state.away && before.hand === state.hand) return
    for (const listener of listeners) listener()
  }
  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    read: (box, by = Date.now() < movesUntil ? 'view' : 'reader') =>
      send({ type: 'read', top: Math.max(0, box.scrollTop), atRest: restsThere(box, rest), by }),
    viewMoves: (ms = DOCK_VIEW_MOVE_MS) => {
      movesUntil = Date.now() + ms
    },
    giveWay: () => send({ type: 'give-way' }),
    byHand: (away) => send({ type: 'hand', away }),
    holds: (on) => send({ type: 'holds', on }),
    writing: (on) => send({ type: 'writing', on }),
    reset: () => send({ type: 'reset' }),
  }
}

export function useInputDock(rest: InputDockRest): InputDockController {
  const [dock] = useState(() => createInputDock(rest))
  return dock
}

const isAway = (dock: InputDockController) => () => dock.getState().away
const never = () => false

export function useInputDockAway(dock: InputDockController): boolean {
  return useSyncExternalStore(dock.subscribe, isAway(dock), never)
}
