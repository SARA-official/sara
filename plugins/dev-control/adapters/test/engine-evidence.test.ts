import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RECORDED_ENGINE_STRATEGIES, matchRecordedEngineProfileEvidence } from '../src/probe.js'

type FixtureEngine = 'claude_code' | 'codex'
interface MutableRawEvidence {
  exitCode: number
  stdout: Uint8Array
  stderr: Uint8Array
}
interface MutableProfileEvidence {
  engine: string
  executable: string
  executableSha256: string
  version: MutableRawEvidence
  help: MutableRawEvidence
}

const fixturesRoot = resolve(__dirname, '../fixtures')
const bytes = (name: string) => readFileSync(resolve(fixturesRoot, name))
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const recorded = {
  claude_code: {
    executable: '/usr/local/bin/claude',
    executableFixture: 'bin/claude-fixture.mjs',
    executableSha256: 'e5589856b10f8946919d9853667a491d71c8be2ed64b9d7f55fd6d822f4b12ce',
    versionFixture: 'claude-version.txt',
    versionSha256: '885d7766d836e17f566a7e7939d3521c76e06bd2fa7204f61492a7c097d67758',
    helpFixture: 'claude-help.txt',
    helpSha256: '4101bd21cec6abcedfaef9fcc897e7fbdfb080f5a7f69844579d0be2845bc14f',
    version: '0.0.0-dev502-fixture',
    transport: 'claude_stream_json_v1',
  },
  codex: {
    executable: '/usr/local/bin/codex',
    executableFixture: 'bin/codex-fixture.mjs',
    executableSha256: 'c8795f799fa87741eb400ff47cb5bd941e6e88e9483d9c07025717f6e9ca216e',
    versionFixture: 'codex-version.txt',
    versionSha256: 'cfdfd96d366533ba0f1d2e99f96b1e37e7130690393e5cebec57a074235ed979',
    helpFixture: 'codex-capabilities.txt',
    helpSha256: '513864576f5e83bf1c05734a5e0c45a402b3e5df730430015618f079da5046bd',
    version: '0.0.0-dev503-fixture',
    transport: 'codex_exec_jsonl_v1',
  },
} as const

const evidenceFor = (engine: FixtureEngine): MutableProfileEvidence => {
  const profile = recorded[engine]
  return {
    engine,
    executable: profile.executable,
    executableSha256: digest(bytes(profile.executableFixture)),
    version: { exitCode: 0, stdout: bytes(profile.versionFixture), stderr: Buffer.alloc(0) },
    help: { exitCode: 0, stdout: bytes(profile.helpFixture), stderr: Buffer.alloc(0) },
  }
}

const expectNoCapabilities = (result: ReturnType<typeof matchRecordedEngineProfileEvidence>) => {
  expect(result.supported).toBe(false)
  expect(result).not.toHaveProperty('capabilities')
  expect(result).not.toHaveProperty('transport')
}

describe('exhaustive package-private engine strategy registry', () => {
  it('pins independent known-answer evidence for every registered strategy', () => {
    expect(Object.keys(RECORDED_ENGINE_STRATEGIES).sort()).toEqual(['claude_code', 'codex'])
    for (const engine of ['claude_code', 'codex'] as const) {
      const profile = recorded[engine]
      expect(digest(bytes(profile.executableFixture))).toBe(profile.executableSha256)
      expect(digest(bytes(profile.versionFixture))).toBe(profile.versionSha256)
      expect(digest(bytes(profile.helpFixture))).toBe(profile.helpSha256)
    }
  })

  it('advertises all five capabilities only for each complete exact structured profile', () => {
    for (const engine of ['claude_code', 'codex'] as const) {
      const result = matchRecordedEngineProfileEvidence(evidenceFor(engine))
      expect(result).toEqual({
        supported: true,
        contractVersion: 1,
        engine,
        executable: recorded[engine].executable,
        executableSha256: recorded[engine].executableSha256,
        version: recorded[engine].version,
        versionOutputSha256: recorded[engine].versionSha256,
        helpOutputSha256: recorded[engine].helpSha256,
        transport: recorded[engine].transport,
        capabilities: [
          'probe',
          'headless_start',
          'session_message',
          'structured_events',
          'structured_results',
        ],
      })
      expect(Object.isFrozen(result)).toBe(true)
      if (result.supported) expect(Object.isFrozen(result.capabilities)).toBe(true)
    }
  })

  it('rejects every missing or drifting tuple as a whole with no partial/text fallback', () => {
    for (const engine of ['claude_code', 'codex'] as const) {
      const missing = evidenceFor(engine)
      Reflect.deleteProperty(missing, 'help')

      const wrongPath = evidenceFor(engine)
      wrongPath.executable = `/tmp/${engine}`

      const wrongExecutable = evidenceFor(engine)
      wrongExecutable.executableSha256 = '0'.repeat(64)

      const nonzeroVersion = evidenceFor(engine)
      nonzeroVersion.version.exitCode = 1

      const nonzeroHelp = evidenceFor(engine)
      nonzeroHelp.help.exitCode = 1

      const versionDrift = evidenceFor(engine)
      versionDrift.version.stdout = Buffer.concat([versionDrift.version.stdout, Buffer.from(' ')])

      const helpDrift = evidenceFor(engine)
      helpDrift.help.stdout = Buffer.concat([helpDrift.help.stdout, Buffer.from(' ')])

      const versionBom = evidenceFor(engine)
      versionBom.version.stdout = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        versionBom.version.stdout,
      ])

      const helpBom = evidenceFor(engine)
      helpBom.help.stdout = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), helpBom.help.stdout])

      const versionStderr = evidenceFor(engine)
      versionStderr.version.stderr = Buffer.from('diagnostic')

      const helpStderr = evidenceFor(engine)
      helpStderr.help.stderr = Buffer.from('diagnostic')

      for (const rejected of [
        missing,
        wrongPath,
        wrongExecutable,
        nonzeroVersion,
        nonzeroHelp,
        versionDrift,
        helpDrift,
        versionBom,
        helpBom,
        versionStderr,
        helpStderr,
      ]) {
        expectNoCapabilities(matchRecordedEngineProfileEvidence(rejected))
      }
    }
  })

  it('rejects unknown and malformed engines without exposing any strategy capability', () => {
    const unknown = evidenceFor('codex')
    unknown.engine = 'unknown'
    expect(matchRecordedEngineProfileEvidence(unknown)).toEqual({
      supported: false,
      engine: null,
      reason: 'UNKNOWN_ENGINE',
    })
    expectNoCapabilities(matchRecordedEngineProfileEvidence(null))
    expectNoCapabilities(matchRecordedEngineProfileEvidence({ engine: 'codex' }))
  })
})
