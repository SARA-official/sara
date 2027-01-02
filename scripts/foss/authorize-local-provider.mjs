import { isIP } from 'node:net'
import pg from 'pg'
import {
  assertDisposableTargetCandidate,
  DbV1Error,
  parseTargetConfiguration,
  targetIdentitySql,
  validateDisposableDatabaseIdentity,
  validateObservedIdentity,
} from '../db-v1/lib.mjs'

class AuthorizationError extends Error {}

function reject(message) {
  throw new AuthorizationError(message)
}

function normalizedPrefix(path) {
  return path.replace(/\/+$/u, '') || '/'
}

function readPolicyArguments(args, mode) {
  if (args.length !== 3) {
    reject('Usage: scripts/foss/start authorize-local-provider <base-url> <pinned-ips> <expires-at>')
  }
  const [baseUrl, addresses, expiresAt] = args
  let endpoint
  try {
    endpoint = new URL(baseUrl)
  } catch {
    reject('The provider base URL must be an absolute HTTP or HTTPS URL.')
  }
  if (!['http:', 'https:'].includes(endpoint.protocol) || !endpoint.hostname ||
    endpoint.hostname.includes('*') || endpoint.username || endpoint.password ||
    /[?#\\]/u.test(baseUrl) || /%(?:2f|5c)/iu.test(endpoint.pathname)) {
    reject('Use one exact HTTP(S) provider base URL without credentials, query, fragment, or ambiguous separators.')
  }
  if (mode === 'custom' && endpoint.protocol !== 'https:') reject('Keyed custom providers require HTTPS.')
  const pinnedAddresses = addresses.split(',').map(address => address.trim())
  if (pinnedAddresses.some(address => address.includes('%') || !isIP(address))) {
    reject('Supply a nonempty comma-separated list of IP addresses without masks or zone identifiers.')
  }
  const expiry = new Date(expiresAt)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(expiresAt) ||
    !Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now()) {
    reject('Supply a future ISO 8601 expiry timestamp with an explicit time zone.')
  }
  return {
    scheme: endpoint.protocol,
    hostname: endpoint.hostname,
    port: endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80'),
    prefix: normalizedPrefix(endpoint.pathname),
    pinnedAddresses,
    expiry: expiry.toISOString(),
    forwardCredentials: mode === 'custom',
  }
}

function readPolicyDatabase(environment, regular) {
  if (environment.SARA_DEPLOYMENT_MODE !== 'foss' ||
    ['demo', 'production'].includes(environment.SARA_RUNTIME_ENVIRONMENT)) {
    reject('Use only the isolated FOSS installation environment.')
  }
  const target = parseTargetConfiguration(environment)
  if (regular) {
    if (environment.SARA_FOSS_PROFILE !== 'regular' || target.targetClass !== 'shared' ||
        ['54322', '55322'].includes(target.port) || ['hosted-sara.example'].includes(target.host) || target.host.endsWith('.hosted-sara.example')) {
      reject('Use the explicit regular FOSS profile and its own Schema V1 database.')
    }
    let servingUrl
    try { servingUrl = new URL(environment.DATABASE_URL) } catch { reject('Set DATABASE_URL to the regular installation runtime database.') }
    if (servingUrl.hostname !== target.host || (servingUrl.port || '5432') !== target.port ||
        decodeURIComponent(servingUrl.pathname.slice(1)) !== target.expectedDatabase) {
      reject('The policy target must be the same database as the installation runtime.')
    }
  } else assertDisposableTargetCandidate(target)
  let privilegedUrl
  try {
    privilegedUrl = new URL(environment.SARA_FOSS_PROVIDER_POLICY_DATABASE_URL)
  } catch {
    reject('Set SARA_FOSS_PROVIDER_POLICY_DATABASE_URL to the isolated privileged policy connection.')
  }
  const port = privilegedUrl.port || '5432'
  let role
  let password
  let database
  try {
    role = decodeURIComponent(privilegedUrl.username)
    password = decodeURIComponent(privilegedUrl.password)
    database = decodeURIComponent(privilegedUrl.pathname.slice(1))
  } catch {
    reject('The privileged policy connection URL is malformed.')
  }
  if (!['postgres:', 'postgresql:'].includes(privilegedUrl.protocol) ||
    privilegedUrl.hostname !== target.host || port !== target.port || database !== target.expectedDatabase ||
    !role || role === 'sara_app' || !password || privilegedUrl.search || privilegedUrl.hash) {
    reject('The privileged policy connection must use the exact installation Schema V1 endpoint and a separate authorized role.')
  }
  return {
    target: { ...target, expectedRole: role },
    client: new pg.Client({
      host: target.host, port: Number(port), database, user: role, password,
      options: '-c search_path=pg_catalog,public',
    }),
  }
}

async function approveEndpoint(client, policy, regular) {
  const installation = await client.query(`
    SELECT tenant_id
    FROM public.foss_welcome_setup
    WHERE installation_id AND ($1::boolean OR claimed_at IS NULL) AND issued_at IS NOT NULL AND tenant_id IS NOT NULL
    FOR UPDATE
  `, [regular])
  if (installation.rowCount !== 1) {
    reject('Issue a setup token for this FOSS installation before approving a provider.')
  }
  const tenantId = installation.rows[0].tenant_id
  const values = [tenantId, policy.scheme, policy.hostname, policy.port, policy.prefix,
    policy.pinnedAddresses, policy.expiry, policy.forwardCredentials]
  const existing = await client.query(`
    SELECT id, enabled AND allow_private_network AND forward_credentials = $8::boolean
      AND pinned_addresses @> $6::inet[] AND $6::inet[] @> pinned_addresses AS same_scope,
      expires_at = $7::timestamptz AS same_expiry
    FROM public.provider_endpoint_policy
    WHERE tenant_id = $1 AND scheme = $2 AND hostname = $3 AND port = $4
      AND coalesce(nullif(rtrim(path_prefix, '/'), ''), '/') = $5
    FOR UPDATE
  `, values)
  if (existing.rowCount) {
    if (existing.rowCount === 1 && existing.rows[0].same_scope === true) {
      if (existing.rows[0].same_expiry === true) return
      if (regular) {
        await client.query('UPDATE public.provider_endpoint_policy SET expires_at = $2, updated_at = clock_timestamp() WHERE id = $1',
          [existing.rows[0].id, policy.expiry])
        return
      }
    }
    reject('An existing endpoint policy differs from this request. Resolve it through the authorized policy owner.')
  }

  const inserted = await client.query(`
    INSERT INTO public.provider_endpoint_policy (
      tenant_id, scheme, hostname, port, path_prefix, pinned_addresses, expires_at,
      allow_private_network, forward_credentials, enabled
    ) VALUES (
      $1, $2, $3, $4, $5,
      ARRAY(SELECT DISTINCT address FROM unnest($6::inet[]) AS pins(address) ORDER BY address),
      $7, true, $8, true
    )
    ON CONFLICT (tenant_id, scheme, hostname, port, path_prefix) DO NOTHING
    RETURNING id
  `, values)
  if (inserted.rowCount !== 1) {
    reject('An endpoint policy was created concurrently. Re-run to confirm whether it is identical.')
  }
}

async function main() {
  const args = process.argv.slice(2)
  const regular = args[0] === '--regular'
  const mode = regular ? args[1] : 'local'
  if (mode !== 'local' && mode !== 'custom') reject('Select local (keyless) or custom (keyed HTTPS).')
  const policy = readPolicyArguments(regular ? args.slice(2) : args, mode)
  const { target, client } = readPolicyDatabase(process.env, regular)
  try {
    await client.connect()
    const observed = await client.query(targetIdentitySql)
    if (observed.rowCount !== 1) reject('The database identity could not be established.')
    validateObservedIdentity(target, observed.rows[0])
    if (!regular) {
      const identity = await client.query(`
      SELECT row_count::integer AS row_count, singleton, identity
      FROM sara_test_identity.sara_test_prove_server_identity()
    `)
      if (identity.rowCount !== 1) reject('The disposable database identity could not be established.')
      validateDisposableDatabaseIdentity(identity.rows[0])
    }

    await client.query('BEGIN')
    try {
      await approveEndpoint(client, policy, regular)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
    process.stdout.write('Provider endpoint policy authorized for this FOSS installation.\n')
  } finally {
    await client.end()
  }
}

main().catch(error => {
  let message = 'Provider policy authorization failed. Check the installation database identity and the privileged role’s policy access.'
  if (error instanceof AuthorizationError) message = error.message
  else if (error instanceof DbV1Error) message = `Schema V1 target verification failed (${error.code}).`
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
})
