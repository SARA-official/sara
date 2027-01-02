// Operator client for the existing authenticated asset-upload and mail-import routes.
// It does not bypass upload policy, choose a database, or enqueue tenant-supplied worker scope.
import { createReadStream, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, extname } from 'node:path'
import { Transform } from 'node:stream'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  base: { type: 'string', default: process.env.PUBLIC_URL },
  tenant: { type: 'string' }, status: { type: 'string' }, file: { type: 'string' }, 'asset-id': { type: 'string' },
  'login-file': { type: 'string', default: '/srv/sara/tmp_sara/demo-owner-login.env' },
} })

async function main() {
  if (!values.base) throw new Error('IMPORT_BASE_OR_PUBLIC_URL_REQUIRED')
  if (!values.tenant || (!values.file && !values['asset-id'] && !values.status)) throw new Error('IMPORT_TENANT_AND_FILE_OR_ASSET_REQUIRED')
  const base = new URL(values.base).origin
  const login = Object.fromEntries(readFileSync(values['login-file'], 'utf8').split(/\r?\n/)
    .filter(line => line.includes('=') && !line.startsWith('#')).map(line => {
      const index = line.indexOf('=')
      return [line.slice(0, index).replace(/^export\s+/, '').trim(), line.slice(index + 1).trim().replace(/^["']|["']$/g, '')]
    }))
  let token
  async function api(method, path, body) {
    const response = await fetch(`${base}${path}`, { method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30 * 60_000) })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(`IMPORT_HTTP_${response.status}_${typeof data.code === 'string' && /^[A-Z0-9_]+$/.test(data.code) ? data.code : 'REQUEST_FAILED'}`)
    return data
  }
  token = (await api('POST', '/api/auth/login', { email: login.SARA_OWNER_EMAIL, password: login.SARA_OWNER_PASSWORD })).access_token
  if (!token) throw new Error('IMPORT_LOGIN_TOKEN_MISSING')
  const me = await api('GET', '/api/me')
  if (me.current_tenant?.id !== values.tenant) throw new Error('IMPORT_AUTHENTICATED_TENANT_MISMATCH')
  if (values.status) {
    console.log(JSON.stringify(await api('GET', `/api/mail-imports/${encodeURIComponent(values.status)}`), null, 2))
    return
  }
  let assetId = values['asset-id']
  if (!assetId) {
    const size = (await stat(values.file)).size
    const extension = extname(values.file).toLowerCase()
    const mime = extension === '.olm' ? 'application/x-outlook-olm' : extension === '.pst' ? 'application/vnd.ms-outlook-pst' : null
    if (!mime) throw new Error('IMPORT_FILE_FORMAT_UNSUPPORTED')
    // This canonical policy check precedes the file upload. Large archives require S4's allowance.
    const upload = await api('POST', '/api/assets/init-upload', {
      filename: basename(values.file), size, mime, read_only: true, no_ai_usage: true,
    })
    assetId = upload.asset_id
    console.log(JSON.stringify({ phase: 'uploading', asset_id: assetId, size_bytes: size }))
    const hash = createHash('sha256')
    const source = createReadStream(values.file)
    const stream = source.pipe(new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); callback(null, chunk) } }))
    source.on('error', error => stream.destroy(error))
    const response = await fetch(upload.signed_upload_url, {
      method: 'PUT', headers: { 'content-type': mime, 'content-length': String(size), 'x-upsert': 'false' },
      body: stream, duplex: 'half', signal: AbortSignal.timeout(30 * 60_000),
    })
    if (!response.ok) { source.destroy(); stream.destroy(); throw new Error(`IMPORT_STORAGE_HTTP_${response.status}`) }
    await api('POST', '/api/assets/finalize-upload', {
      asset_id: assetId, asset_version_id: upload.asset_version_id, actual_size: size, checksum: hash.digest('hex'),
    })
  }
  const imported = await api('POST', '/api/mail-imports', { asset_id: assetId })
  console.log(JSON.stringify({ ...imported, tenant_id: me.current_tenant.id,
    counts_url: `${base}/api/mail-imports/${imported.id}`, account_send: false }))
}
main().catch(error => {
  const code = typeof error?.message === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.message)
    ? error.message : 'MAIL_IMPORT_OPERATOR_FAILED'
  console.error(code)
  process.exitCode = 1
})
