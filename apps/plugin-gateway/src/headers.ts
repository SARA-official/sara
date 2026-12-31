import type { GatewayConfig } from './config'

export type ResponseClass = 'asset' | 'other'

/**
 * Content Security Policy for a served plugin asset. Plugin UI may load scripts, styles, images
 * and fonts only from the gateway origin itself, never inline, and may open no network connection
 * of its own: its only channel is the MessagePort the product host hands it. The `sandbox`
 * directive keeps the document in an opaque origin even when it is opened directly rather than
 * through the host's sandboxed iframe. Only the configured product origins may frame it.
 */
export const assetContentSecurityPolicy = (config: GatewayConfig): string =>
  [
    "default-src 'none'",
    `script-src ${config.publicOrigin}`,
    `style-src ${config.publicOrigin}`,
    `img-src ${config.publicOrigin}`,
    `font-src ${config.publicOrigin}`,
    "connect-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${config.productOrigins.join(' ')}`,
    'sandbox allow-scripts',
  ].join('; ')

/** Policy for everything that is not a verified asset: nothing may load, frame, or run. */
export const LOCKED_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  'sandbox',
].join('; ')

export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'

/**
 * Headers every response carries, errors included. Cache-Control is `no-store` here; the asset
 * handler upgrades it to immutable only after the full hash chain has been verified.
 */
export const baseSecurityHeaders = (
  config: GatewayConfig,
  responseClass: ResponseClass
): Record<string, string> => ({
  'content-security-policy':
    responseClass === 'asset' ? assetContentSecurityPolicy(config) : LOCKED_CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  // An opaque-origin document's no-cors subresource requests (images, fonts) carry origin `null`,
  // so a same-site or same-origin policy would block the plugin's own images. Assets are public,
  // immutable, content-addressed bytes; everything else stays same-origin.
  'cross-origin-resource-policy': responseClass === 'asset' ? 'cross-origin' : 'same-origin',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
})
