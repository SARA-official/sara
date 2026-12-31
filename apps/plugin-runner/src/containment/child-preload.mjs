// TD-046 S4: the runner-owned placement gate for plugin children (delegated-cgroup backend).
//
// The runner starts every child as `node --import=<this file> ... <plugin entrypoint>`. Node
// evaluates `--import` modules to completion before it loads the main entry, so nothing below
// returns -- and no plugin module is even read -- until the runner has written this process into
// its own child cgroup and said so on the handshake descriptor.
//
// Protocol on fd 5 (a socketpair the runner opened): this file writes `ready <pid>\n`; the runner
// places the pid into the child cgroup, verifies /proc/<pid>/cgroup and answers `placed\n`. Any
// other answer, end of stream, an oversized line or the deadline exits 70 before plugin code runs.
// The descriptor is closed afterwards, so plugin code cannot reach the runner through it.
//
// Plain JavaScript with no imports beyond node:fs: this file runs inside the child, as the child
// identity, before anything else.
import { closeSync, readSync, writeSync } from 'node:fs'

const HANDSHAKE_FD = 5
const DEADLINE_MS = 30_000
const MAX_LINE = 64

const refuse = () => {
  try {
    closeSync(HANDSHAKE_FD)
  } catch {
    // Already closed: nothing more to release.
  }
  process.exit(70)
}

const pause = (milliseconds) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

const readAnswer = () => {
  const deadline = Date.now() + DEADLINE_MS
  const buffer = Buffer.alloc(MAX_LINE)
  let text = ''
  while (!text.includes('\n')) {
    let count
    try {
      count = readSync(HANDSHAKE_FD, buffer, 0, buffer.length, null)
    } catch (error) {
      if (error?.code === 'EAGAIN' && Date.now() < deadline) {
        pause(5)
        continue
      }
      return null
    }
    if (count === 0) return null
    text += buffer.toString('latin1', 0, count)
    if (text.length > MAX_LINE) return null
  }
  return text.slice(0, text.indexOf('\n'))
}

try {
  writeSync(HANDSHAKE_FD, `ready ${process.pid}\n`)
} catch {
  refuse()
}
const answer = readAnswer()
if (answer !== 'placed') refuse()
closeSync(HANDSHAKE_FD)
