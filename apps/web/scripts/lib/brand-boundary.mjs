import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const owner = 'design-system/primitives/SaraLogo/index.tsx'
const mark =
  /(?:^|[^\w-])sara-(?:mark|logo)-(?:light|dark|\$\{)[^\s]*\.svg|\/(?:brand|icons)\/sara-(?:mark|logo)[.-]/i

/** Apply to every web surface, including those outside the legacy migration registry. */
export function brandViolations(path, source) {
  if (path === owner) return []
  return source.split(/\r?\n/).flatMap((line, i) => {
    if (!mark.test(line) || /^\s*(?:\/\/|\/\*|\*|<!--)/.test(line)) return []
    return [`apps/web/src/${path}:${i + 1} DIRECT_SARA_MARK use SaraLogo from @/design-system`]
  })
}

export function checkBrandBoundary(src) {
  const issues = []
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name)
      if (entry.isDirectory()) scan(file)
      else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|s?css|less|html|mdx)$/.test(file)) {
        const path = relative(src, file).split(sep).join('/')
        issues.push(...brandViolations(path, readFileSync(file, 'utf8')))
      }
    }
  }
  scan(src)
  return issues
}
