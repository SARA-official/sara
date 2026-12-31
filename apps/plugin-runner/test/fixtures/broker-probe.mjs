import { createReadStream, createWriteStream, readFileSync, writeFileSync } from 'node:fs'

// Probe fixture: issues an opaque broker secret, spends it on a network fetch (so the runner-side
// observer can capture the reference), then terminates according to input.mode:
//   'complete'        -> write a successful result envelope
//   'oversized-result' -> write a result envelope beyond the canonical public result-byte limit
//   'corrupt-result'  -> write an invalid UTF-8 result line (protocol error after broker use)
//   'stall'           -> stay alive until the runner terminates the child (cancel/deadline paths)
//   'replay'          -> spend input.secretReference (issued by an earlier invocation) instead
// Capability frames use the canonical four-byte unsigned big-endian length-prefixed JSON format.

const invocation = JSON.parse(readFileSync(0, 'utf8'))
const input = invocation.input ?? {}

const requests = createWriteStream('', { fd: 3, autoClose: false })
const responses = createReadStream('', { fd: 4, autoClose: false })

const bufferedFrames = []
const waiters = []
let responseBuffer = Buffer.alloc(0)
responses.on('data', (chunk) => {
  responseBuffer = Buffer.concat([responseBuffer, Buffer.from(chunk)])
  while (responseBuffer.byteLength >= 4) {
    const length = responseBuffer.readUInt32BE(0)
    if (responseBuffer.byteLength < 4 + length) break
    const frame = JSON.parse(responseBuffer.subarray(4, 4 + length).toString('utf8'))
    responseBuffer = responseBuffer.subarray(4 + length)
    const waiter = waiters.shift()
    if (waiter === undefined) bufferedFrames.push(frame)
    else waiter(frame)
  }
})

const nextFrame = () =>
  new Promise((resolve) => {
    const frame = bufferedFrames.shift()
    if (frame !== undefined) resolve(frame)
    else waiters.push(resolve)
  })

const call = async (id, method, params) => {
  const payload = Buffer.from(JSON.stringify({ v: 1, id, method, params }), 'utf8')
  const frame = Buffer.allocUnsafe(4 + payload.byteLength)
  frame.writeUInt32BE(payload.byteLength, 0)
  payload.copy(frame, 4)
  await new Promise((resolve, reject) => {
    requests.write(frame, (error) =>
      error === null || error === undefined ? resolve() : reject(error)
    )
  })
  return nextFrame()
}

const writeResult = (envelope) => {
  writeFileSync(1, `${JSON.stringify(envelope)}\n`)
}

let reference = input.secretReference ?? null
if (reference === null) {
  const secretResponse = await call('rpc_probe_secret', 'secrets.get.v1', { key: 'PROBE_SECRET' })
  if (secretResponse.ok !== true) throw new Error('Probe secret issuance failed.')
  reference = secretResponse.result
}

const fetchResponse = await call('rpc_probe_fetch', 'network.fetch.v1', {
  url: 'https://probe.example.test/v1',
  authorization: { scheme: 'bearer', secret_reference: reference },
})

if (input.mode === 'replay') {
  if (fetchResponse.ok === true) {
    writeResult({
      schema_version: 1,
      runtime_api_version: 1,
      dispatch_id: invocation.dispatch_id,
      attempt_id: invocation.attempt_id,
      ok: true,
      result: { replayResolved: true },
    })
  } else {
    writeResult({
      schema_version: 1,
      runtime_api_version: 1,
      dispatch_id: invocation.dispatch_id,
      attempt_id: invocation.attempt_id,
      ok: false,
      error: fetchResponse.error,
    })
  }
} else if (fetchResponse.ok !== true) {
  throw new Error('Probe network fetch failed.')
} else if (input.mode === 'corrupt-result') {
  writeFileSync(1, Buffer.from([0xc3, 0x28, 0x0a]))
} else if (input.mode === 'oversized-result') {
  writeResult({
    schema_version: 1,
    runtime_api_version: 1,
    dispatch_id: invocation.dispatch_id,
    attempt_id: invocation.attempt_id,
    ok: true,
    result: { oversized: 'x'.repeat(262_144) },
  })
} else if (input.mode !== 'stall') {
  writeResult({
    schema_version: 1,
    runtime_api_version: 1,
    dispatch_id: invocation.dispatch_id,
    attempt_id: invocation.attempt_id,
    ok: true,
    result: { probe: 'completed' },
  })
}

if (input.mode === 'stall') {
  setInterval(() => undefined, 1_000)
}
