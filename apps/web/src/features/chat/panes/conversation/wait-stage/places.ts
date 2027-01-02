import { useEffect, useState } from 'react'

export const LOOP_MS = 4400

export interface Activity {
  id: string
  area: string
  running: boolean
}

interface Places {
  slots: [string | null, string | null]
  queue: string[]
  known: Set<string>
  next: number
  place: 0 | 1
  revision: string
}

function empty(revision: string): Places {
  return { slots: [null, null], queue: [], known: new Set(), next: 0, place: 1, revision }
}

// A loop belongs to its place. A later arrival never moves the other picture or resets its clock.
function update(previous: Places, activities: Activity[], revision: string, now: number): Places {
  const byId = new Map(activities.map(activity => [activity.id, activity]))
  const state: Places = { ...previous, revision, known: new Set([...previous.known].filter(id => byId.has(id))),
    slots: [...previous.slots], queue: previous.queue.filter(id => byId.has(id)) }
  for (const place of [0, 1] as const) {
    const id = state.slots[place]
    if (id && !byId.has(id)) state.slots[place] = null
  }
  for (const { id, area } of activities) {
    if (state.known.has(id)) continue
    state.known.add(id)
    // A next page takes over its finished picture. Simultaneous reads retain distinct places.
    const same = state.slots.findIndex(other => other && byId.get(other)?.area === area && !byId.get(other)?.running)
    if (same >= 0) state.slots[same] = id
    else state.queue.push(id)
  }
  if (!state.slots.some(Boolean)) {
    state.slots[0] = state.queue.shift() ?? null
    state.next = now + LOOP_MS / 2
    state.place = 1
  } else if (now >= state.next) {
    const other = state.place === 0 ? 1 : 0
    const id = state.slots[state.place]
    const running = id && byId.get(id)?.running
    if (running && state.queue.length && !state.slots[other]) {
      // The second read missed its first tick. Start it in the vacant place,
      // then give it a full loop before that place can rotate again.
      state.slots[other] = state.queue.shift()!
    } else {
      if (!running || state.queue.length) {
        state.slots[state.place] = state.queue.shift() ?? null
        if (id && running) state.queue.push(id)
      }
      state.place = other
    }
    state.next = now + LOOP_MS / 2
  }
  return state
}

export function usePlaces(activities: Activity[]) {
  const revision = JSON.stringify(activities)
  const [state, setState] = useState(() => update(empty(revision), activities, revision, Date.now()))
  if (state.revision !== revision) setState(update(state, activities, revision, Date.now()))
  useEffect(() => {
    if (!state.slots.some(Boolean)) return
    const handle = window.setTimeout(() => setState(update(state, activities, revision, Date.now())),
      Math.max(0, state.next - Date.now()))
    return () => window.clearTimeout(handle)
  }, [state, revision])
  return state.slots
}
