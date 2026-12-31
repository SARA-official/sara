// vega-embed 7 publishes its types only through package.json "exports", which the repo's
// `moduleResolution: "node"` cannot read. Point the bare specifier at the shipped declaration
// so `import('vega-embed')` and `import type { EmbedOptions } from 'vega-embed'` type-check.
// Type-only: runtime resolution is the bundler's and is unaffected.
declare module 'vega-embed' {
  export * from 'vega-embed/build/embed'
  export { default } from 'vega-embed/build/embed'
}
