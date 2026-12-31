#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse } from '@formatjs/icu-messageformat-parser'

import { loadMigratedScope, resolveMigratedDirectories } from './lib/migrated-scope.mjs'

const REPOSITORY_ROOT = resolve(
  process.env.SARA_CHECK_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
)
const MESSAGES_ROOT = resolve(REPOSITORY_ROOT, 'apps/web/messages')
const I18N_ROOT = resolve(REPOSITORY_ROOT, 'apps/web/src/i18n')
const SUPPORTED_LOCALES = ['en', 'de']

function lineForOffset(source, offset) {
  return source.slice(0, offset).split('\n').length
}

function skipWhitespace(source, start) {
  let index = start
  while (/\s/u.test(source[index] || '')) index += 1
  return index
}

function readJsonString(source, start) {
  let index = start + 1
  let escaped = false
  while (index < source.length) {
    const character = source[index]
    if (!escaped && character === '"') {
      const raw = source.slice(start, index + 1)
      return { end: index + 1, value: JSON.parse(raw) }
    }
    if (!escaped && character === '\\') escaped = true
    else escaped = false
    index += 1
  }
  throw new Error(`unterminated JSON string at line ${lineForOffset(source, start)}`)
}

function duplicateJsonKeys(source) {
  const duplicates = []

  function scanValue(start, path) {
    let index = skipWhitespace(source, start)
    if (source[index] === '{') {
      index += 1
      const keys = new Set()
      while (true) {
        index = skipWhitespace(source, index)
        if (source[index] === '}') return index + 1
        const keyToken = readJsonString(source, index)
        const keyPath = [...path, keyToken.value]
        if (keys.has(keyToken.value)) duplicates.push(keyPath.join('.'))
        keys.add(keyToken.value)
        index = skipWhitespace(source, keyToken.end)
        index += 1 // JSON.parse already proved this is a colon.
        index = scanValue(index, keyPath)
        index = skipWhitespace(source, index)
        if (source[index] === '}') return index + 1
        index += 1 // comma
      }
    }

    if (source[index] === '[') {
      index += 1
      let item = 0
      while (true) {
        index = skipWhitespace(source, index)
        if (source[index] === ']') return index + 1
        index = scanValue(index, [...path, String(item)])
        item += 1
        index = skipWhitespace(source, index)
        if (source[index] === ']') return index + 1
        index += 1
      }
    }

    if (source[index] === '"') return readJsonString(source, index).end
    while (index < source.length && !/[\]},]/u.test(source[index])) index += 1
    return index
  }

  scanValue(0, [])
  return duplicates
}

function validateIcu(message) {
  try {
    parse(message)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function jsonFiles(directory) {
  if (!existsSync(directory)) return new Map()
  const files = new Map()

  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const path = resolve(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && entry.name.endsWith('.json')) {
        files.set(relative(directory, path).split(sep).join('/'), path)
      }
    }
  }

  walk(directory)
  return files
}

function flattenMessages(value, prefix = '', keys = new Set(), strings = new Map()) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}.${key}` : key
      flattenMessages(child, path, keys, strings)
    }
    return { keys, strings }
  }

  if (prefix) {
    keys.add(prefix)
    if (typeof value === 'string') strings.set(prefix, value)
  }
  return { keys, strings }
}

function readCatalogue(path, namespace, violations) {
  const source = readFileSync(path, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    violations.push(`INVALID_JSON ${relative(REPOSITORY_ROOT, path)}: ${error.message}`)
    return null
  }

  for (const duplicate of duplicateJsonKeys(source)) {
    violations.push(`DUPLICATE_KEY ${namespace}.${duplicate}`)
  }

  const flattened = flattenMessages(parsed)
  for (const [key, value] of flattened.strings) {
    const reason = validateIcu(value)
    if (reason) violations.push(`INVALID_ICU ${namespace}.${key}: ${reason}`)
  }
  return flattened
}

function namespaceFor(file) {
  return file.replace(/\.json$/u, '').replaceAll('/', '.')
}

function overlaps(left, right) {
  const child = relative(left, right)
  const parent = relative(right, left)
  const contained = (path) =>
    path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !path.startsWith(sep))
  return contained(child) || contained(parent)
}

function main() {
  const { directories } = loadMigratedScope()
  const i18nActive = resolveMigratedDirectories(directories).some(({ path }) =>
    overlaps(path, I18N_ROOT)
  )
  if (!i18nActive) {
    console.log('no i18n scope active; nothing to check')
    return
  }
  if (!existsSync(MESSAGES_ROOT)) {
    console.log('no message catalogues yet')
    return
  }

  const violations = []
  for (const entry of readdirSync(MESSAGES_ROOT, { withFileTypes: true })) {
    if (entry.isDirectory() && !SUPPORTED_LOCALES.includes(entry.name)) {
      violations.push(`UNSUPPORTED_LOCALE ${entry.name}`)
    }
  }

  const english = jsonFiles(resolve(MESSAGES_ROOT, 'en'))
  const german = jsonFiles(resolve(MESSAGES_ROOT, 'de'))
  const namespaceFiles = [...new Set([...english.keys(), ...german.keys()])].sort()

  for (const file of namespaceFiles) {
    const englishPath = english.get(file)
    const germanPath = german.get(file)
    if (!englishPath) {
      violations.push(`MISSING_NAMESPACE en/${file}`)
      continue
    }
    if (!germanPath) {
      violations.push(`MISSING_NAMESPACE de/${file}`)
      continue
    }

    const namespace = namespaceFor(file)
    const englishCatalogue = readCatalogue(englishPath, namespace, violations)
    const germanCatalogue = readCatalogue(germanPath, namespace, violations)
    if (!englishCatalogue || !germanCatalogue) continue

    for (const key of englishCatalogue.keys) {
      if (!germanCatalogue.keys.has(key)) violations.push(`MISSING_DE ${namespace}.${key}`)
    }
    for (const key of germanCatalogue.keys) {
      if (!englishCatalogue.keys.has(key)) violations.push(`EXTRA_DE ${namespace}.${key}`)
    }
  }

  if (violations.length > 0) {
    for (const violation of violations.sort()) console.error(violation)
    process.exitCode = 1
    return
  }
  console.log(`i18n parity clean: ${namespaceFiles.length} namespace file(s)`)
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
