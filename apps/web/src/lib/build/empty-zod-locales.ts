// Browser-bundle stand-in for zod's `locales/index.js` barrel; see `turbopack.resolveAlias` in
// next.config.js. zod's default English error map is imported from `locales/en.js` directly and is
// unaffected. Nothing in the web app reads `z.locales`, so the 46 catalogues are dead weight there.
export {}
