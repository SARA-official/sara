// @vitest-environment node

import a11yConfig from '../../vitest.a11y.config'
import mainConfig from '../../vitest.config'

function testConfig(config: typeof mainConfig) {
  if (typeof config === 'function' || config instanceof Promise || Array.isArray(config)) {
    throw new Error('Expected a static Vitest configuration object.')
  }
  return config.test
}

describe('accessibility suite discovery contract', () => {
  it('keeps ordinary source tests in the main suite while excluding colocated a11y tests', () => {
    const config = testConfig(mainConfig)

    expect(config?.include).toContain('src/**/*.{test,spec}.{ts,tsx}')
    expect(config?.exclude).toContain('src/**/*.a11y.test.tsx')
  })

  it('selects only harness and colocated accessibility tests in the a11y suite', () => {
    const config = testConfig(a11yConfig)

    expect(config?.include).toEqual(['test/a11y/**/*.test.{ts,tsx}', 'src/**/*.a11y.test.tsx'])
    expect(config?.include).not.toContain('src/**/*.{test,spec}.{ts,tsx}')
  })
})
