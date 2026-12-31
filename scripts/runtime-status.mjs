#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXACT_COMMIT = /^[0-9a-f]{40}$/i

export const ENVIRONMENTS = [
  {
    name: 'app',
    processes: ['sara-core-dev', 'sara-web'],
  },
  {
    name: 'dev',
    processes: ['sara-core-dev-preview', 'sara-web-dev-preview'],
  },
  {
    name: 'demo',
    processes: ['sara-core-demo', 'sara-web-demo'],
  },
]

function stringValue(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function assignmentFromArgs(args, key) {
  const prefix = `${key}=`
  for (const argument of args) {
    if (typeof argument === 'string' && argument.startsWith(prefix)) {
      return argument.slice(prefix.length)
    }
  }
  return null
}

function optionFromArgs(args, option) {
  const index = args.indexOf(option)
  return index >= 0 ? stringValue(args[index + 1]) : null
}

function readAllowlistedRuntimeFiles(args, readJson) {
  const result = { buildCommit: null, port: null }

  for (const argument of args) {
    if (typeof argument !== 'string') continue

    if (argument.endsWith('/.sara-core-runtime-env.json')) {
      try {
        const values = readJson(argument)?.values
        result.buildCommit ??= stringValue(values?.BUILD_COMMIT)
        result.port ??= stringValue(values?.PORT)
      } catch {
        // The process may be changing releases while status is being read.
      }
      continue
    }

    if (!argument.startsWith('{')) continue
    try {
      const metadataPath = JSON.parse(argument)?.SARA_BUILD_METADATA_PATH
      if (typeof metadataPath !== 'string') continue
      result.buildCommit ??= stringValue(readJson(metadataPath)?.build_commit)
    } catch {
      // Ignore unrelated JSON arguments and transiently unavailable metadata.
    }
  }

  return result
}

export function extractProcessRuntime(
  row,
  readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, 'utf8')),
  readProcessEnvironment = (pid) => fs.readFileSync(`/proc/${pid}/environ`)
) {
  const pm2Environment = row?.pm2_env ?? {}
  const processEnvironment = pm2Environment.env ?? {}
  const args = Array.isArray(pm2Environment.args) ? pm2Environment.args : []
  const fileValues = readAllowlistedRuntimeFiles(args, readJson)
  const childEnvironment = {}
  if (Number.isSafeInteger(row?.pid) && row.pid > 0) {
    try {
      for (const assignment of readProcessEnvironment(row.pid).toString('utf8').split('\0')) {
        const separator = assignment.indexOf('=')
        if (separator <= 0) continue
        const key = assignment.slice(0, separator)
        if (key === 'BUILD_COMMIT' || key === 'PORT') {
          childEnvironment[key] = assignment.slice(separator + 1)
        }
      }
    } catch {
      // The process may restart between pm2 jlist and this allowlisted read.
    }
  }

  return {
    name: stringValue(row?.name) ?? 'unknown',
    status: stringValue(pm2Environment.status) ?? 'unknown',
    sourcePath: stringValue(pm2Environment.pm_cwd),
    pm2BuildCommit:
      stringValue(pm2Environment.BUILD_COMMIT) ??
      stringValue(processEnvironment.BUILD_COMMIT) ??
      assignmentFromArgs(args, 'BUILD_COMMIT') ??
      fileValues.buildCommit,
    childBuildCommit: stringValue(childEnvironment.BUILD_COMMIT),
    port:
      stringValue(childEnvironment.PORT) ??
      stringValue(pm2Environment.PORT) ??
      stringValue(processEnvironment.PORT) ??
      assignmentFromArgs(args, 'PORT') ??
      optionFromArgs(args, '-p') ??
      fileValues.port,
  }
}

export function sourceRootFor(processes) {
  const paths = processes.map((process) => process.sourcePath).filter(Boolean)
  if (paths.length === 0) return null

  const withoutWorkspacePackage = paths.map((sourcePath) =>
    sourcePath.replace(/\/apps\/(?:core|web)\/?$/, '')
  )
  const first = withoutWorkspacePackage[0]
  return withoutWorkspacePackage.every((sourcePath) => sourcePath === first) ? first : null
}

function unavailable(reason) {
  return { available: false, reason }
}

export function inspectCheckout(sourceRoot, runGit) {
  if (!sourceRoot) return unavailable('process source paths are missing or disagree')

  try {
    const topLevel = runGit(sourceRoot, ['rev-parse', '--show-toplevel'])
    if (fs.realpathSync(topLevel) !== fs.realpathSync(sourceRoot)) {
      return unavailable('source path is inside a different Git checkout')
    }

    const head = runGit(sourceRoot, ['rev-parse', 'HEAD']).toLowerCase()
    const branch = runGit(sourceRoot, ['branch', '--show-current']) || 'detached'
    return { available: true, branch, head }
  } catch {
    return unavailable('source path is not a standalone Git checkout')
  }
}

export function classifyMutability(sourceRoot, checkout) {
  if (/^\/srv\/sara\/\.sara-releases\/(?:production|dev-preview)\//u.test(sourceRoot ?? '')) {
    return 'immutable'
  }
  if (checkout.available) return 'mutable'
  return 'unknown'
}

export function commitDistance(fromCommit, toCommit, runRepositoryGit) {
  if (!EXACT_COMMIT.test(fromCommit ?? '') || !EXACT_COMMIT.test(toCommit ?? '')) {
    return unavailable('an exact 40-hex commit is unavailable')
  }

  try {
    return {
      available: true,
      behind: Number(runRepositoryGit(['rev-list', '--count', `${fromCommit}..${toCommit}`])),
      ahead: Number(runRepositoryGit(['rev-list', '--count', `${toCommit}..${fromCommit}`])),
    }
  } catch {
    return unavailable('one or both commits are unavailable in the local repository')
  }
}

export function collectRuntimeStatus(
  pm2Rows,
  { runGit, canonicalOriginDev, runCanonicalGit, readJson, readProcessEnvironment }
) {
  return ENVIRONMENTS.map((environment) => {
    const processes = environment.processes.map((processName) => {
      const row = pm2Rows.find((candidate) => candidate?.name === processName)
      return row
        ? extractProcessRuntime(row, readJson, readProcessEnvironment)
        : {
            name: processName,
            status: 'missing',
            sourcePath: null,
            pm2BuildCommit: null,
            childBuildCommit: null,
            port: null,
          }
    })
    const sourceRoot = sourceRootFor(processes)
    const checkout = inspectCheckout(sourceRoot, runGit)
    const runCombinedGit = (args) => runCanonicalGit(sourceRoot, args)
    const mutability = classifyMutability(sourceRoot, checkout)

    return {
      ...environment,
      mutability,
      sourceRoot,
      checkout,
      checkoutToOriginDev: checkout.available
        ? commitDistance(checkout.head, canonicalOriginDev, runCombinedGit)
        : unavailable(checkout.reason),
      processes: processes.map((process) => {
        const childCommit = EXACT_COMMIT.test(process.childBuildCommit ?? '')
          ? process.childBuildCommit.toLowerCase()
          : null
        const runtimeCommit =
          mutability === 'immutable' && checkout.available && childCommit === checkout.head
            ? childCommit
            : null
        return {
          ...process,
          childCommit,
          runtimeCommit,
          runtimeToCheckout: checkout.available
            ? commitDistance(childCommit, checkout.head, runCombinedGit)
            : unavailable(checkout.reason),
          runtimeToOriginDev: checkout.available
            ? commitDistance(childCommit, canonicalOriginDev, runCombinedGit)
            : unavailable(checkout.reason),
        }
      }),
    }
  })
}

function renderDistance(distance) {
  return distance.available
    ? `behind=${distance.behind} ahead=${distance.ahead}`
    : `unknown:${distance.reason}`
}

function renderValue(value, reason = 'not reported by PM2') {
  return value ?? `unknown (${reason})`
}

export function renderRuntimeStatus(environments, canonicalOriginDev) {
  const lines = []
  lines.push(`origin/dev remote=${renderValue(canonicalOriginDev, 'remote ref unavailable')}`)
  for (const environment of environments) {
    const branch = environment.checkout.available
      ? environment.checkout.branch
      : `unknown:${environment.checkout.reason}`
    const head = environment.checkout.available
      ? environment.checkout.head
      : `unknown:${environment.checkout.reason}`
    lines.push(
      `${environment.name} mode=${environment.mutability} branch=${branch} checkout=${head} checkout->dev=${renderDistance(environment.checkoutToOriginDev)}`
    )

    for (const process of environment.processes) {
      lines.push(
        `  ${process.name} status=${process.status} port=${renderValue(process.port)} PM2_BUILD=${renderValue(process.pm2BuildCommit)} CHILD_BUILD=${renderValue(process.childBuildCommit, 'allowlisted process value unavailable')} code=${renderValue(process.runtimeCommit, environment.mutability === 'mutable' ? 'mutable watcher identity is not a single verified commit' : 'child BUILD_COMMIT does not match checkout')} child->head=${renderDistance(process.runtimeToCheckout)} child->dev=${renderDistance(process.runtimeToOriginDev)} path=${renderValue(process.sourcePath)}`
      )
    }
  }
  return `${lines.join('\n')}\n`
}

export function runRuntimeStatus({ execute = execFileSync } = {}) {
  const pm2Rows = JSON.parse(execute('pm2', ['jlist'], { encoding: 'utf8' }))
  const runGit = (cwd, args, options = {}) =>
    execute('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      ...options,
    }).trim()
  let canonicalOriginDev = null
  try {
    canonicalOriginDev = runGit(
      REPOSITORY_ROOT,
      ['ls-remote', '--exit-code', 'origin', 'refs/heads/dev'],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 10_000 }
    ).split(/\s/u)[0]
  } catch {
    // A failed fresh read must not silently degrade to a cached tracking ref.
  }
  const runCanonicalGit = (sourceRoot, args) => {
    const gitObjects = runGit(sourceRoot, ['rev-parse', '--git-path', 'objects'])
    const alternate = path.isAbsolute(gitObjects)
      ? gitObjects
      : path.resolve(sourceRoot, gitObjects)
    return runGit(REPOSITORY_ROOT, args, {
      env: { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate },
    })
  }
  const environments = collectRuntimeStatus(pm2Rows, {
    runGit,
    canonicalOriginDev,
    runCanonicalGit,
  })
  return renderRuntimeStatus(environments, canonicalOriginDev)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(runRuntimeStatus())
  } catch (error) {
    process.stderr.write(
      `runtime:status failed: ${error instanceof Error ? error.message : String(error)}\n`
    )
    process.exitCode = 1
  }
}
