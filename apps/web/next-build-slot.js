'use strict'

const {
  copyFileSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} = require('node:fs')
const { join, relative, resolve, sep } = require('node:path')

const ACTIVE_NEXT_DIST_DIR = '.next'
const BOARD_CANDIDATE_SELECTOR = 'board-candidate'
const BOARD_CANDIDATE_DIST_DIR = '.next-board-candidate'
const DEMO_BUILD_SELECTOR_PREFIX = 'demo-'
const DEMO_BUILD_SELECTOR_PATTERN = /^demo-[0-9a-f]{40}$/u
const DEMO_SHA_PATTERN = /^[0-9a-f]{40}$/u
const ORIGINAL_STATIC_MANIFEST = '.sara-original-static-files.json'

/**
 * Resolves the one Next.js output directory before any plugin or Next configuration is consumed.
 *
 * This function has no filesystem authority: it selects a closed fixed Board path, a SHA-bound
 * Demo build path, or the active default. A failed Demo build can leave partial output only in its
 * target-specific directory, never in the currently selected build directory.
 */
function resolveNextDistDir(selector) {
  if (selector === undefined || selector === '') return ACTIVE_NEXT_DIST_DIR
  if (selector === BOARD_CANDIDATE_SELECTOR) return BOARD_CANDIDATE_DIST_DIR
  if (typeof selector === 'string' && DEMO_BUILD_SELECTOR_PATTERN.test(selector)) {
    return `.next-${selector}`
  }

  throw new Error(
    `Unsupported SARA_WEB_BUILD_SLOT "${selector}". Expected "${BOARD_CANDIDATE_SELECTOR}", "${DEMO_BUILD_SELECTOR_PREFIX}<40 lowercase hex>" or unset.`
  )
}

function assertDirectory(path, label) {
  const info = lstatSync(path)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`${label} must be a real directory.`)
  }
}

function assertRegularFile(path, label) {
  const info = lstatSync(path)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`${label} must be a regular file.`)
  }
}

function assertContained(root, path, label) {
  const rel = relative(root, path)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || resolve(root, rel) !== path) {
    throw new Error(`${label} escapes its static directory.`)
  }
}

function inventoryStaticFiles(staticRoot) {
  assertDirectory(staticRoot, 'Next static directory')
  const files = []
  const visit = (directory, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new Error('Next static assets must not contain symlinks.')
      const name = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) visit(path, name)
      else if (entry.isFile()) files.push(name)
      else throw new Error('Next static assets must be regular files or directories.')
    }
  }
  visit(staticRoot)
  return files.sort()
}

function validateManifestFiles(files) {
  if (!Array.isArray(files) || files.some((file) => typeof file !== 'string')) {
    throw new Error('Original Next static manifest has an invalid file list.')
  }
  const seen = new Set()
  for (const file of files) {
    const parts = file.split('/')
    if (
      !file || file.startsWith('/') || file.includes('\\') ||
      parts.some((part) => !part || part === '.' || part === '..') || seen.has(file)
    ) {
      throw new Error('Original Next static manifest contains an unsafe or duplicate path.')
    }
    seen.add(file)
  }
  return [...files].sort()
}

function readOriginalStaticFiles(slotRoot, staticRoot) {
  const manifestPath = join(slotRoot, ORIGINAL_STATIC_MANIFEST)
  try {
    assertRegularFile(manifestPath, 'Original Next static manifest')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest?.schema !== 'sara.next-original-static-files.v1') {
      throw new Error('Original Next static manifest has an unexpected schema.')
    }
    return validateManifestFiles(manifest.files)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return inventoryStaticFiles(staticRoot)
  }
}

function snapshotOriginalStaticFiles(slotRoot, staticRoot) {
  const manifestPath = join(slotRoot, ORIGINAL_STATIC_MANIFEST)
  try {
    assertRegularFile(manifestPath, 'Original Next static manifest')
    return readOriginalStaticFiles(slotRoot, staticRoot)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const files = inventoryStaticFiles(staticRoot)
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ schema: 'sara.next-original-static-files.v1', files }, null, 2)}\n`,
    { flag: 'wx', mode: 0o600 }
  )
  return files
}

function ensureStaticParents(staticRoot, relativeFile) {
  const parts = relativeFile.split('/')
  let directory = staticRoot
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part)
    try {
      assertDirectory(directory, 'Next static asset parent')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      mkdirSync(directory)
      assertDirectory(directory, 'Next static asset parent')
    }
  }
  return join(directory, parts.at(-1))
}

function existingStaticAsset(staticRoot, relativeFile) {
  const parts = relativeFile.split('/')
  let path = staticRoot
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    if (index < parts.length - 1) assertDirectory(path, 'Previous static asset parent')
    else assertRegularFile(path, 'Previous static asset')
  }
  return path
}

/** Preserve one prior build's original native static files without inheriting older copies. */
function retainPreviousStaticAssets({ webRoot, previousWebRoot = webRoot, previousSha, nextSha }) {
  if (!DEMO_SHA_PATTERN.test(previousSha ?? '') || !DEMO_SHA_PATTERN.test(nextSha ?? '')) {
    throw new Error('Static asset retention requires exact lowercase 40-character build SHAs.')
  }
  if (previousSha === nextSha) return { copied: [] }
  if (typeof webRoot !== 'string' || !webRoot) throw new Error('Static asset retention requires a web root.')

  const canonicalWebRoot = realpathSync(webRoot)
  assertDirectory(canonicalWebRoot, 'Web root')
  const canonicalPreviousWebRoot = realpathSync(previousWebRoot)
  assertDirectory(canonicalPreviousWebRoot, 'Previous Web root')
  const previousRoot = join(canonicalPreviousWebRoot, resolveNextDistDir(`${DEMO_BUILD_SELECTOR_PREFIX}${previousSha}`))
  const nextRoot = join(canonicalWebRoot, resolveNextDistDir(`${DEMO_BUILD_SELECTOR_PREFIX}${nextSha}`))
  assertContained(canonicalPreviousWebRoot, previousRoot, 'Previous build slot')
  assertContained(canonicalWebRoot, nextRoot, 'Next build slot')
  assertDirectory(previousRoot, 'Previous build slot')
  assertDirectory(nextRoot, 'Next build slot')
  const previousStatic = join(previousRoot, 'static')
  const nextStatic = join(nextRoot, 'static')
  assertDirectory(previousStatic, 'Previous Next static directory')
  assertDirectory(nextStatic, 'Next Next static directory')

  // Capture the new slot's complete native inventory before bringing old URLs forward.
  snapshotOriginalStaticFiles(nextRoot, nextStatic)
  const previousFiles = readOriginalStaticFiles(previousRoot, previousStatic)
  const copied = []
  for (const file of previousFiles) {
    const source = existingStaticAsset(previousStatic, file)
    const destination = ensureStaticParents(nextStatic, file)
    assertContained(previousStatic, source, 'Previous static asset')
    assertContained(nextStatic, destination, 'Next static asset')
    try {
      lstatSync(destination)
      assertRegularFile(destination, 'Existing next static asset')
      continue
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    copyFileSync(source, destination, constants.COPYFILE_EXCL)
    copied.push(file)
  }
  return { copied }
}

module.exports = {
  ACTIVE_NEXT_DIST_DIR,
  BOARD_CANDIDATE_DIST_DIR,
  BOARD_CANDIDATE_SELECTOR,
  DEMO_BUILD_SELECTOR_PREFIX,
  DEMO_BUILD_SELECTOR_PATTERN,
  resolveNextDistDir,
  retainPreviousStaticAssets,
}
