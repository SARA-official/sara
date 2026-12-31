// TD-046 S4 negative pole: a preload that does NOT wait for placement. With it, plugin code runs
// before the runner has placed the child -- the ordering the real child-preload.mjs exists to
// prevent. Used only to prove the ordering detector in delegated-cgroup.test.ts can fail.
export {}
