export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // `type-enum` is deliberately NOT overridden. `@commitlint/config-conventional` already supplies
    // build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test — which is the
    // convention this file declares it extends.
    //
    // A seven-type override lived here from 2026-01-28 (`7edc4c7df`) until 2026-08-18. It was never
    // a decision: it arrived inside a commit titled "complete M4 core entity schema
    // implementation" and no commit since discussed it. It silently forbade `build`, `ci`, `perf`
    // and `revert`, and because nothing ran commitlint outside the local hook, each omission was
    // discovered only by blocking somebody. `ci` surfaced on 2026-08-18 when a merged commit
    // (`37c3418a4`) turned out to violate it; `revert` surfaced hours later when it rejected a
    // revert written to unblock every deploy on the host. A revert is authored under time pressure
    // by definition, which is when a rejected type costs the most.
    //
    // Narrowing below the standard you extend is only worth doing on purpose. This one was not, so
    // it is removed rather than extended a third time.
    'subject-case': [0],
  },
}
