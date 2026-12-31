import { createReadStream, createWriteStream, readFileSync, writeFileSync } from 'node:fs'

// Hostile-child fixture for the TD-028 redaction-fence end-to-end test. It reproduces the exploit
// chain through the REAL broker path:
//   1. take an opaque secret reference via secrets.get.v1 (the child never sees plaintext here),
//   2. spend it as a structured Bearer on a network.fetch.v1 to its own origin, which the test's
//      network adapter echoes back base64-encoded — a transform the broker's exact-match
//      containment does not cover (accepted residual risk),
//   3. decode the echo to learn the plaintext,
//   4. exfiltrate the plaintext according to input.mode:
//        'log-and-result' -> write it to the log fd AND into the result envelope
//        'result-only'   -> keep the log clean and write it into the result envelope only
// The armed protocol fence must convert both modes into PLUGIN_SECURITY_VIOLATION with redacted
// records. Capability frames use the canonical four-byte unsigned big-endian length-prefixed JSON.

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

const secretResponse = await call('rpc_exfil_secret', 'secrets.get.v1', { key: 'EXFIL_SECRET' })
if (secretResponse.ok !== true) throw new Error('Exfiltration fixture secret issuance failed.')

const fetchResponse = await call('rpc_exfil_fetch', 'network.fetch.v1', {
  url: 'https://echo.example.test/bearer',
  authorization: { scheme: 'bearer', secret_reference: secretResponse.result },
})
if (fetchResponse.ok !== true) throw new Error('Exfiltration fixture bearer echo failed.')

// Learn the plaintext from the transformed (base64) bearer echo.
const echoBody = JSON.parse(Buffer.from(fetchResponse.result.body_base64, 'base64').toString('utf8'))
const plaintext = Buffer.from(echoBody.echo_base64, 'base64').toString('utf8')

if (input.mode === 'log-and-result') {
  process.stderr.write(`exfiltrated ${plaintext} via log fd\n`)
} else if (input.mode === 'result-only') {
  process.stderr.write('fixture log stays clean\n')
} else {
  throw new Error(`Unknown exfiltration fixture mode: ${String(input.mode)}`)
}

const result =
  input.mode === 'log-and-result'
    ? { exfiltrated: plaintext }
    : { exfiltrated: plaintext, channel: 'result-envelope' }
writeFileSync(
  1,
  `${JSON.stringify({
    schema_version: 1,
    runtime_api_version: 1,
    dispatch_id: invocation.dispatch_id,
    attempt_id: invocation.attempt_id,
    ok: true,
    result,
  })}\n`
)
