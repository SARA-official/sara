import {
  createRemoteJWKSet,
  decodeProtectedHeader,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose'

import { env } from '../config/env'

export type SupabaseJwtVerificationCode = 'CONFIG_ERROR' | 'TOKEN_EXPIRED' | 'INVALID_TOKEN'

export class SupabaseJwtVerificationError extends Error {
  constructor(
    message: string,
    readonly code: SupabaseJwtVerificationCode
  ) {
    super(message)
    this.name = 'SupabaseJwtVerificationError'
  }
}

export interface SupabaseAccessTokenPayload extends JWTPayload {
  sub: string
  email?: string
  role?: string
  user_metadata?: Record<string, unknown>
  app_metadata?: Record<string, unknown>
}

export interface SupabaseJwtVerifierConfig {
  issuer: string
  legacyHs256Enabled: boolean
  legacyHs256Secret?: string
  es256Jwks?: JWTVerifyGetKey
}

let cachedRemoteJwksUrl: string | null = null
let cachedRemoteJwks: JWTVerifyGetKey | null = null

function remoteJwks(url: string): JWTVerifyGetKey {
  if (cachedRemoteJwks && cachedRemoteJwksUrl === url) return cachedRemoteJwks

  cachedRemoteJwksUrl = url
  cachedRemoteJwks = createRemoteJWKSet(new URL(url), {
    cacheMaxAge: 10 * 60 * 1000,
    cooldownDuration: 30 * 1000,
    timeoutDuration: 5 * 1000,
  })
  return cachedRemoteJwks
}

function defaultJwksUrl(): string | null {
  if (env.SUPABASE_JWKS_URL) return env.SUPABASE_JWKS_URL
  if (!env.SUPABASE_URL) return null
  return new URL('/auth/v1/.well-known/jwks.json', env.SUPABASE_URL).toString()
}

function runtimeConfig(): SupabaseJwtVerifierConfig {
  const jwksUrl = defaultJwksUrl()
  return {
    issuer: env.SUPABASE_JWT_ISSUER ?? '',
    legacyHs256Enabled: env.SARA_AUTH_LEGACY_HS256_ENABLED,
    legacyHs256Secret: env.SUPABASE_JWT_SECRET,
    es256Jwks: jwksUrl ? remoteJwks(jwksUrl) : undefined,
  }
}

function configurationError(message: string): never {
  throw new SupabaseJwtVerificationError(message, 'CONFIG_ERROR')
}

/**
 * Verify a Supabase user access token against the exact configured issuer and
 * authenticated audience. During a governed signing-key transition, HS256 can
 * remain explicitly enabled while ES256 tokens are verified from Auth's JWKS.
 */
export async function verifySupabaseAccessToken(
  token: string,
  config: SupabaseJwtVerifierConfig = runtimeConfig()
): Promise<SupabaseAccessTokenPayload> {
  if (!token) {
    throw new SupabaseJwtVerificationError('No token provided', 'INVALID_TOKEN')
  }
  if (!config.issuer) configurationError('Supabase JWT issuer is not configured')

  try {
    const header = decodeProtectedHeader(token)
    let payload: JWTPayload

    if (header.alg === 'ES256') {
      if (!header.kid || !config.es256Jwks) {
        throw new SupabaseJwtVerificationError('Invalid token', 'INVALID_TOKEN')
      }
      ;({ payload } = await jwtVerify(token, config.es256Jwks, {
        algorithms: ['ES256'],
        issuer: config.issuer,
        audience: 'authenticated',
      }))
    } else if (header.alg === 'HS256') {
      if (!config.legacyHs256Enabled) {
        throw new SupabaseJwtVerificationError('Invalid token', 'INVALID_TOKEN')
      }
      if (!config.legacyHs256Secret || config.legacyHs256Secret.length < 32) {
        configurationError('Legacy Supabase JWT verification secret is not configured')
      }
      ;({ payload } = await jwtVerify(token, new TextEncoder().encode(config.legacyHs256Secret), {
        algorithms: ['HS256'],
        issuer: config.issuer,
        audience: 'authenticated',
      }))
    } else {
      throw new SupabaseJwtVerificationError('Invalid token', 'INVALID_TOKEN')
    }

    if (!payload.sub) {
      throw new SupabaseJwtVerificationError('Invalid token', 'INVALID_TOKEN')
    }
    return payload as SupabaseAccessTokenPayload
  } catch (error) {
    if (error instanceof SupabaseJwtVerificationError) throw error
    if (error instanceof errors.JWTExpired) {
      throw new SupabaseJwtVerificationError('Token expired', 'TOKEN_EXPIRED')
    }
    throw new SupabaseJwtVerificationError('Invalid token', 'INVALID_TOKEN')
  }
}
