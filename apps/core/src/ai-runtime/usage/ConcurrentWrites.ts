import { currentDatabaseWriteScope, type DatabaseConnectionScope } from '../../config/database-connection-scope'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'

interface Waiting<I, O> { input: I; resolve: (value: O) => void; reject: (error: unknown) => void }

const nextTurn = () => new Promise<void>(resolve => { setImmediate(resolve) })

/**
 * Independent calls of one actor share a statement when they wait for the same write slot.
 *
 * A chat turn writes one statement at a time. Twelve relevance judgments used to queue for it with
 * about ten statements each. Everything that arrives while a statement runs now leaves with the next
 * one. Nothing waits for company: the first caller starts at once, and there is no size or timer.
 * `execute` returns one result per input, in order, and every row keeps its own key and its own checks.
 */
export class ConcurrentWrites<I, O> {
  private readonly lanes = new WeakMap<DatabaseConnectionScope, Map<string, Waiting<I, O>[]>>()

  private static readonly shared = new WeakMap<object, Map<string, unknown>>()

  constructor(private readonly execute: (inputs: I[]) => Promise<O[]>) {}

  /** Each search builds its own gateway. Parallel searches still wait for the same slot, so they share. */
  static of<I, O>(db: object, name: string, execute: (inputs: I[]) => Promise<O[]>): ConcurrentWrites<I, O> {
    let named = this.shared.get(db)
    if (!named) this.shared.set(db, named = new Map())
    const existing = named.get(name)
    if (existing) return existing as ConcurrentWrites<I, O>
    const created = new ConcurrentWrites(execute)
    named.set(name, created)
    return created
  }

  run(input: I): Promise<O> {
    const scope = currentDatabaseWriteScope()
    if (!scope) return this.single(input)
    let actors = this.lanes.get(scope)
    if (!actors) this.lanes.set(scope, actors = new Map())
    // Session settings of the statement come from this context. Never mix two of them.
    const actor = JSON.stringify(getDatabaseTenantContext() ?? null)
    return new Promise<O>((resolve, reject) => {
      const waiting = actors!.get(actor)
      if (waiting) return void waiting.push({ input, resolve, reject })
      actors!.set(actor, [{ input, resolve, reject }])
      void this.drain(actors!, actor)
    })
  }

  private async single(input: I): Promise<O> {
    return (await this.execute([input]))[0]!
  }

  private async drain(actors: Map<string, Waiting<I, O>[]>, actor: string): Promise<void> {
    for (;;) {
      // Callers released by the previous statement reach this point within the same loop turn.
      await nextTurn()
      const batch = actors.get(actor)!
      if (!batch.length) return void actors.delete(actor)
      actors.set(actor, [])
      try {
        const results = await this.execute(batch.map(item => item.input))
        batch.forEach((item, index) => item.resolve(results[index]!))
      } catch (error) {
        if (batch.length === 1) { batch[0]!.reject(error); continue }
        // The statement was rolled back as a whole. Each caller gets the answer to its own row.
        for (const item of batch) await this.single(item.input).then(item.resolve, item.reject)
      }
    }
  }
}

interface Question { key: string; load: () => Promise<unknown> }
type Answer = { value: unknown } | { error: unknown }

/**
 * Callers of one actor that ask the same question while the previous read runs share the next one.
 *
 * This is not a cache. A shared read starts after each of its callers asked, so nobody gets an older
 * credential, policy or setting than an own read would return, and a finished read is never reused.
 */
export async function readTogether<T>(db: object, name: string, key: unknown, load: () => Promise<T>): Promise<T> {
  const reads = ConcurrentWrites.of<Question, Answer>(db, 'read:' + name, async questions => {
    const started = new Map<string, Promise<Answer>>()
    return Promise.all(questions.map(question => {
      let answer = started.get(question.key)
      if (!answer) started.set(question.key, answer = question.load().then(value => ({ value }), error => ({ error })))
      return answer
    }))
  })
  const answer = await reads.run({ key: JSON.stringify(key), load })
  if ('error' in answer) throw answer.error
  return answer.value as T
}
