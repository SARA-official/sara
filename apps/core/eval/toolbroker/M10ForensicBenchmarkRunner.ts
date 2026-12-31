import type { Kysely } from 'kysely'

import type { Database } from '../../src/config/database'
import { M6ForensicBenchmarkHarness } from './M6ForensicBenchmarkHarness'
import { loadM6ForensicBenchmarkPack } from './M6ForensicBenchmarkFixtureRegistry'
import {
  evaluateM10ForensicBenchmark,
  type M10ForensicBenchmarkResult,
} from './M10ForensicBenchmarkEvaluator'
import { M10ForensicSupplementalHarness } from './M10ForensicSupplementalHarness'

/** Runs the locked forensic corpus without changing rollout or milestone state. */
export class M10ForensicBenchmarkRunner {
  constructor(private readonly db: Kysely<Database>) {}

  async run(input: { actorUserId: string }): Promise<M10ForensicBenchmarkResult> {
    const [{ pack }, source, supplemental] = await Promise.all([
      loadM6ForensicBenchmarkPack(),
      new M6ForensicBenchmarkHarness(this.db).run(input),
      new M10ForensicSupplementalHarness(this.db).run(),
    ])
    return evaluateM10ForensicBenchmark({ pack, source, supplemental })
  }
}
