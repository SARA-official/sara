// TD-046 S4 ordering probe: stands in for plugin code. The first thing it does is record that it
// ran, into the ordering log the test's fake cgroupfs also writes `placed` into.
import { appendFileSync } from 'node:fs'

appendFileSync(process.env.SARA_TEST_ORDER_LOG, 'plugin\n')
if (process.env.SARA_TEST_LINGER === '1') setTimeout(() => undefined, 5_000)
