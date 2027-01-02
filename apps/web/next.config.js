const { resolveNextDistDir } = require('./next-build-slot')
const { resolve } = require('node:path')

// Resolve and validate the operator-only selector before loading plugins or constructing the Next
// configuration. An invalid value therefore cannot start a build or consume the active `.next`.
const distDir = resolveNextDistDir(process.env.SARA_WEB_BUILD_SLOT)
const isDevelopment = process.env.NODE_ENV === 'development'

const createNextIntlPlugin = require('next-intl/plugin')
const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts')

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Board's fixed candidate cache and Demo's SHA-specific production slots never replace the
  // currently served `.next` output. The unset default remains Next.js's normal production slot.
  distDir,
  reactStrictMode: true,
  devIndicators: false,
  // Next 16.1.6 retains five recently pinged pages by default. Demo's webpack
  // process grew 6.85 GB in 15 minutes across eight compiled routes (21.9).
  // Keep active-page HMR, but let inactive route entries leave the dev compiler.
  // Full routes remain available on demand; returning to one may recompile it.
  ...(isDevelopment ? { onDemandEntries: { maxInactiveAge: 25_000, pagesBufferLength: 2 } } : {}),
  typescript: {
    // Set only by sara-deploy for dev-preview builds, where the deployed SHA is
    // CI-attested and the type check already ran for exactly that commit.
    ignoreBuildErrors: process.env.SARA_DEPLOY_SKIP_TYPECHECK === '1',
  },
  transpilePackages: ['@sara/ui', '@sara/contracts'],
  turbopack: {
    resolveAlias: {
      // zod v4 re-exports all 46 error-message catalogues (`export * as locales from
      // "../locales/index.js"` in classic/external.js, core/index.js and mini/external.js), which
      // put ~150 KB into the shared browser chunk every route loads. Nothing here reads
      // `z.locales`; the default English map is imported from `../locales/en.js` and stays real.
      // Browser condition only, so server bundles keep the genuine module. The exact relative
      // specifier is used by zod alone in this dependency tree (checked 2026-10-02).
      '../locales/index.js': { browser: './src/lib/build/empty-zod-locales.ts' },
    },
  },
  webpack: (config) => {
    // vega-canvas has an optional node-only `canvas` dependency that Turbopack tolerates but webpack
    // (`next dev --webpack`) fails on with "Module not found". Map it to false for client and server.
    config.resolve = config.resolve || {}
    config.resolve.alias = { ...(config.resolve.alias || {}), canvas: false }
    // Dependencies are shared by symlink, but a SHA build must compile its own workspace sources.
    // Directory aliases cover both package roots and existing /src/* subpath imports.
    if (distDir.startsWith('.next-demo-')) {
      config.resolve.alias['@sara/ui'] = resolve(__dirname, '../../packages/ui')
      config.resolve.alias['@sara/contracts'] = resolve(__dirname, '../../packages/contracts')
    }
    config.resolve.fallback = { ...(config.resolve.fallback || {}), canvas: false }
    // Next's webpack css-loader runs `.module.css` in CSS-modules mode 'pure', which rejects selectors
    // without a local class (e.g. `:global([data-x])`). Turbopack accepts them, and the repo's stylesheets
    // rely on that. Relax to 'local' (same semantics, no purity check); no CSS file edits needed.
    const relaxCssModulesPurity = (rules) => {
      for (const rule of rules || []) {
        if (!rule || typeof rule !== 'object') continue
        for (const entry of [].concat(rule.use || [], rule.loader ? [rule] : [])) {
          const modules = entry && typeof entry === 'object' ? entry.options?.modules : null
          if (modules && typeof modules === 'object' && modules.mode === 'pure') modules.mode = 'local'
        }
        relaxCssModulesPurity(rule.oneOf)
        relaxCssModulesPurity(rule.rules)
      }
    }
    relaxCssModulesPurity(config.module?.rules)
    return config
  },
  experimental: {
    // `next dev` only. Next 16.1.6 can deadlock while starting on a restored Turbopack file cache:
    // the file watcher start holds its write lock and waits for parallel jobs while every other
    // native worker waits for that lock. Measured 2026-12-30/31: one cache state hung 5 of 6 starts,
    // with this switch 3 of 3 came up, an empty cache never hung. The price is a cold compile of each
    // page after every restart. Remove when a Next version without this deadlock is in use.
    turbopackFileSystemCacheForDev: false,
    // Avoid 413 on same-origin API uploads routed through Next.js.
    proxyClientMaxBodySize: '30mb',
    // Keep request parsing limits aligned for larger multipart/json uploads.
    serverActions: {
      bodySizeLimit: '30mb',
    },
  },
  // `next dev` only, and it fails closed: an origin absent from this list is refused.
  // Every entry is therefore a predicate, and a predicate must not name a machine — the
  // previous host address survived the 2026-08-20 DNS cutover here as five dead entries
  // nobody had reason to notice. Domain names and loopback name a role, not a host, so
  // they follow the deployment instead of decaying with it. Developing against a raw
  // address again means adding it here, which Next.js announces as a blocked origin
  // rather than failing silently.
  allowedDevOrigins: [
    'app.hosted-sara.example',
    'api.hosted-sara.example',
    'board.hosted-sara.example',
    'demo.hosted-sara.example',
    'localhost:3000',
    '127.0.0.1:3000',
    'https://app.hosted-sara.example',
    'https://api.hosted-sara.example',
    'https://demo.hosted-sara.example',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ],
  async headers() {
    return [
      {
        // Every route of this app is HTML (server components, chat, settings), so the
        // security headers apply to the whole path space. Static assets carry them too,
        // which costs nothing and keeps the rule independent of Next's route manifest.
        source: '/:path*',
        headers: [
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
        ],
      },
      {
        // The clips of the waiting stage carry their hash in the name, like the portrait.
        source: '/:clip(sara-(?:thinking|looking|typing)(?:-still)?\\.[0-9a-f]{64}\\.(?:mp4|jpg))',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      {
        source:
          '/sara-portrait.9817f3093c9335c73c676d7070274d8d1a16c5d3d7bf1394cb011815c40289cf.jpg',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
    ]
  },
}

module.exports = withNextIntl(nextConfig)
