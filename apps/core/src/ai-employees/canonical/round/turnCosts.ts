// Judgments of a knowledge search store their outcome before the search uses them. Booking their cost
// takes several more statements on the same connections, so it waits until no knowledge read is running.
// The stored outcome and its open reservation are what budget recovery replays if this process ends first.
export function createTurnCosts() {
  const open = new Set<Promise<void>>()
  let reading = 0
  let ended = false
  const waiting: (() => void)[] = []
  const release = () => { for (const resume of waiting.splice(0)) resume() }
  return {
    settling(work: Promise<unknown>) {
      const done: Promise<void> = work.then(() => {}, () => {}).then(() => { open.delete(done) })
      open.add(done)
    },
    beforeSettlement: () => reading && !ended ? new Promise<void>(resolve => { waiting.push(resolve) }) : Promise.resolve(),
    whileReading: <A extends unknown[], R>(read: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      reading++
      try { return await read(...args) } finally { if (!--reading) release() }
    },
    /** The turn is over, also after a stop or a failure: book everything that is still open. */
    async settled() {
      ended = true
      release()
      await Promise.all(open)
    },
  }
}
