import { resolve } from 'node:path'

const repositoryRoot = resolve(__dirname, '../../../..')

export function repositoryPath(...segments: string[]): string {
  return resolve(repositoryRoot, ...segments)
}
