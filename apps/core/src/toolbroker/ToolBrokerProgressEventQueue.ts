/**
 * Progress frames, written behind the tool call instead of inside it.
 *
 * A single internal read reported progress three times, and each report cost an INSERT into
 * `tool_broker_progress_event` plus an UPDATE of `tool_broker_run.semantic_progress_at` --  six
 * synchronous round trips spent telling the record what the read was about to do next, while the
 * caller waited. Progress is the one thing in this path that nothing downstream reads back during
 * the run, so it is the one thing that can leave the await chain.
 *
 * What this is NOT allowed to reorder: frames within a run. A progress row that lands after the
 * phase it precedes is worse than a slow one, so each run gets its own serial queue and its rows
 * are written in the order they were reported. Different runs are independent and drain
 * concurrently.
 *
 * Terminal and authority events are not progress and do not come through here. They stay on the
 * caller's await chain, and the caller drains this queue for the run first so the terminal row can
 * never overtake the frames that precede it.
 *
 * Failures are logged and dropped. A progress frame that cannot be written must never turn a
 * completed read into a failed one -- that was already the contract when these writes were
 * awaited, and moving them off the path does not get to weaken it.
 */

/** The shape this queue writes. Structural, so it does not drag the run service into its tests. */
export interface ToolBrokerProgressEventWrite {
  tenantId: string
  runId: string
  [key: string]: unknown
}

/**
 * The most frames held across all runs before the oldest are dropped.
 *
 * A database outage must not turn observability into a memory leak: the queue keeps growing only
 * while writes are failing, which is exactly when nothing is draining it. Dropping the oldest
 * frames of the affected run keeps the most recent phase -- the one a reader actually wants -- and
 * bounds the cost of an outage to a fixed amount of memory.
 */
export const TOOL_BROKER_PROGRESS_QUEUE_MAX_PENDING = 256

interface RunQueue {
  events: ToolBrokerProgressEventWrite[]
  draining: boolean
  /** Resolved when this run's queue has drained; replaced each time draining restarts. */
  idle: Promise<void>
  resolveIdle: () => void
}

export class ToolBrokerProgressEventQueue {
  private readonly queues = new Map<string, RunQueue>()
  private pendingTotal = 0
  private droppedTotal = 0
  private warnedAboutDropping = false

  constructor(
    private readonly write: (event: ToolBrokerProgressEventWrite) => Promise<unknown>,
    private readonly warn: (message: string) => void = (message) => console.warn(message)
  ) {}

  /** Frames waiting to be written, across all runs. For tests and for a health read. */
  get pending(): number {
    return this.pendingTotal
  }

  /** Frames dropped because the queue was full. Non-zero means the database was not keeping up. */
  get dropped(): number {
    return this.droppedTotal
  }

  /**
   * Accept a frame and return immediately.
   *
   * Deliberately not async: the whole point is that the caller does not wait, and returning a
   * promise here would invite an `await` that quietly puts the round trip back.
   */
  enqueue(event: ToolBrokerProgressEventWrite): void {
    const queue = this.queueFor(event.runId)
    queue.events.push(event)
    this.pendingTotal += 1
    this.enforceBound(queue)
    if (!queue.draining) void this.drain(event.runId)
  }

  /**
   * Wait until everything queued for this run has been written or dropped.
   *
   * The caller uses this before writing a terminal or authority event, so the durable order of a
   * run's rows still matches the order its phases happened in.
   */
  async flush(runId: string): Promise<void> {
    const queue = this.queues.get(runId)
    if (!queue) return
    await queue.idle
  }

  /** Wait for every run. For shutdown and for tests that assert on final state. */
  async flushAll(): Promise<void> {
    await Promise.all([...this.queues.keys()].map((runId) => this.flush(runId)))
  }

  private queueFor(runId: string): RunQueue {
    const existing = this.queues.get(runId)
    if (existing) return existing
    let resolveIdle: () => void = () => undefined
    const idle = new Promise<void>((resolve) => {
      resolveIdle = resolve
    })
    const created: RunQueue = { events: [], draining: false, idle, resolveIdle }
    this.queues.set(runId, created)
    return created
  }

  private enforceBound(queue: RunQueue): void {
    while (this.pendingTotal > TOOL_BROKER_PROGRESS_QUEUE_MAX_PENDING && queue.events.length > 0) {
      queue.events.shift()
      this.pendingTotal -= 1
      this.droppedTotal += 1
      if (!this.warnedAboutDropping) {
        this.warnedAboutDropping = true
        // One line, not one per frame: a backlog drops many, and a warning per drop would turn a
        // database problem into a log problem on top of it.
        this.warn(
          `[tool-broker] progress frame backlog exceeded ${TOOL_BROKER_PROGRESS_QUEUE_MAX_PENDING}; dropping oldest frames. Progress rows are incomplete while this persists.`
        )
      }
    }
  }

  private async drain(runId: string): Promise<void> {
    const queue = this.queues.get(runId)
    if (!queue || queue.draining) return
    queue.draining = true
    try {
      while (queue.events.length > 0) {
        const event = queue.events.shift()!
        this.pendingTotal -= 1
        try {
          await this.write(event)
        } catch (error) {
          this.warn(
            `[tool-broker] progress frame for run ${runId} was not recorded: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
        }
      }
    } finally {
      queue.draining = false
      this.queues.delete(runId)
      queue.resolveIdle()
    }
  }
}
