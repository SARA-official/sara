import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'

import { DbV1Error } from './lib.mjs'

const evidencePath = (directory, name) => {
  if (!/^(?:before|after)$/u.test(name)) {
    throw new DbV1Error('INVALID_ADOPTION_EVIDENCE_NAME', 'data evidence name is not allowlisted')
  }
  return resolve(directory, `${name}.json`)
}

export const readImmutableEvidence = (directory, name) => {
  const path = evidencePath(directory, name)
  if (!existsSync(path)) {
    throw new DbV1Error(
      'ADOPTION_DATA_EVIDENCE_REQUIRED',
      `${name} data evidence is absent from the protected adoption directory`
    )
  }
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o600) {
    throw new DbV1Error(
      'ADOPTION_DATA_EVIDENCE_REQUIRED',
      `${name} data evidence is not a root-owned mode-0600 regular file`
    )
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new DbV1Error('ADOPTION_DATA_EVIDENCE_REQUIRED', `${name} data evidence is invalid JSON`)
  }
}

export const retainImmutableEvidence = (directory, name, document) => {
  if (directory === null) return document
  const destination = evidencePath(directory, name)
  if (existsSync(destination)) return readImmutableEvidence(directory, name)

  const temporary = resolve(directory, `.${name}.${process.pid}.${randomUUID()}.tmp`)
  writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  chmodSync(temporary, 0o600)
  try {
    linkSync(temporary, destination)
    return document
  } catch (error) {
    if (error?.code === 'EEXIST') return readImmutableEvidence(directory, name)
    throw error
  } finally {
    unlinkSync(temporary)
  }
}
