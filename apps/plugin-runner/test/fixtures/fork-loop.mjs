import { spawn } from 'node:child_process'

// TD-046 S1 fixture (spawned directly): tries to start 200 long-lived processes. Under the scope's
// TasksMax the kernel refuses the fork (EAGAIN) well before that; the fixture reports how many
// started and how many were refused on stdout, then keeps its children alive for the cleanup
// assertion. Every sleeper exits on its own after 30 s as a host-safety net.
let started = 0
let refused = 0
const codes = new Set()
for (let index = 0; index < 200; index += 1) {
  try {
    const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
    child.on('error', (error) => {
      refused += 1
      started -= 1
      codes.add(error.code)
    })
    started += 1
  } catch (error) {
    refused += 1
    codes.add(error.code)
  }
}
setTimeout(() => {
  process.stdout.write(`${JSON.stringify({ started, refused, codes: [...codes] })}\n`)
  setInterval(() => undefined, 1_000)
}, 500)
