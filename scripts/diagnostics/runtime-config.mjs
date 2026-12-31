export function requireDiagnosticEnv(name) {
  const value = process.env[name]
  if (!value?.trim()) {
    throw new Error(`Missing required environment variable: ${name}`)
  }
  return value
}

export function readDiagnosticUrl(name, fallback) {
  const value = (process.env[name]?.trim() || fallback).replace(/\/+$/, '')
  const parsed = new URL(value)
  const hostname = parsed.hostname.replace(/^\[|\]$/gu, '')
  const isLoopback = ['127.0.0.1', '::1', 'localhost'].includes(hostname)
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/' ||
    (parsed.protocol !== 'https:' && !isLoopback)
  ) {
    throw new Error(
      `${name} must be a bare HTTPS origin (or HTTP loopback origin) without credentials, path, query, or fragment`
    )
  }
  return value
}
