import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { getAtomicContextPageCapabilities } from './atomic-context-capabilities.server'

const originalInitiative = process.env.SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED
const originalContact = process.env.SARA_AU4_CONTACT_CONTEXT_UI_ENABLED
const originalDam = process.env.SARA_AU4_DAM_CONTEXT_UI_ENABLED
const originalWiki = process.env.SARA_AU6_WIKI_UI_ENABLED

function restore(name: string, original: string | undefined): void {
  if (original === undefined) delete process.env[name]
  else process.env[name] = original
}

afterEach(() => {
  restore('SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED', originalInitiative)
  restore('SARA_AU4_CONTACT_CONTEXT_UI_ENABLED', originalContact)
  restore('SARA_AU4_DAM_CONTEXT_UI_ENABLED', originalDam)
  restore('SARA_AU6_WIKI_UI_ENABLED', originalWiki)
})

describe('Atomic Context page capabilities', () => {
  // Previously this asserted both AU4 surfaces default OFF and that only an exact "true" enabled
  // them. Neither variable was ever set in any running environment, so that default meant the two
  // shipped AU context panels never mounted anywhere. The default is now ON; these tests state the
  // new behaviour rather than keep the old assertion passing. The AU6 wiki panel and the contact
  // raw-units surface were written to the same rule, so all four flags read identically.
  it('defaults all four surfaces on when no variable is set', () => {
    delete process.env.SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED
    delete process.env.SARA_AU4_CONTACT_CONTEXT_UI_ENABLED
    delete process.env.SARA_AU4_DAM_CONTEXT_UI_ENABLED
    delete process.env.SARA_AU6_WIKI_UI_ENABLED

    expect(getAtomicContextPageCapabilities()).toEqual({
      initiativeDetail: true,
      contactDetail: true,
      assetDetail: true,
      wikiPanel: true,
    })
  })

  // The AU4.feature-off-rollback one-step feature-off, in its new direction.
  it('turns off each independent page flag on an exact false', () => {
    process.env.SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED = 'false'
    process.env.SARA_AU4_CONTACT_CONTEXT_UI_ENABLED = 'false'
    process.env.SARA_AU4_DAM_CONTEXT_UI_ENABLED = 'false'
    process.env.SARA_AU6_WIKI_UI_ENABLED = 'false'

    expect(getAtomicContextPageCapabilities()).toEqual({
      initiativeDetail: false,
      contactDetail: false,
      assetDetail: false,
      wikiPanel: false,
    })
  })

  // The contact raw-units panel is its own flag on purpose: the contact and initiative routes now
  // mount the same AU4 block, and either route has to be switchable off without taking the other
  // one with it.
  it('keeps the four page flags independent of each other', () => {
    process.env.SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED = 'false'
    process.env.SARA_AU4_CONTACT_CONTEXT_UI_ENABLED = 'true'
    process.env.SARA_AU4_DAM_CONTEXT_UI_ENABLED = 'true'
    process.env.SARA_AU6_WIKI_UI_ENABLED = 'false'

    expect(getAtomicContextPageCapabilities()).toEqual({
      initiativeDetail: false,
      contactDetail: true,
      assetDetail: true,
      wikiPanel: false,
    })

    process.env.SARA_AU4_CONTACT_CONTEXT_UI_ENABLED = 'false'
    process.env.SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED = 'true'
    expect(getAtomicContextPageCapabilities()).toMatchObject({
      initiativeDetail: true,
      contactDetail: false,
    })
  })

  // Case and surrounding whitespace are normalised before the comparison, so an operator typing
  // ' FALSE ' still gets the feature-off they asked for.
  it('accepts a padded, upper-case false as a real feature-off', () => {
    process.env.SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED = '  FALSE  '
    process.env.SARA_AU4_CONTACT_CONTEXT_UI_ENABLED = 'FALSE'
    process.env.SARA_AU4_DAM_CONTEXT_UI_ENABLED = 'False'
    process.env.SARA_AU6_WIKI_UI_ENABLED = ' false '

    expect(getAtomicContextPageCapabilities()).toEqual({
      initiativeDetail: false,
      contactDetail: false,
      assetDetail: false,
      wikiPanel: false,
    })
  })

  // Only an exact false disables. A value that is neither 'true' nor 'false' leaves the panel on --
  // stated explicitly because it is the deliberate asymmetry of a default-on flag: a typo can no
  // longer silently hide a shipped surface.
  it('leaves a surface on for any value that is not an exact false', () => {
    process.env.SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED = '0'
    process.env.SARA_AU4_CONTACT_CONTEXT_UI_ENABLED = 'no'
    process.env.SARA_AU4_DAM_CONTEXT_UI_ENABLED = ''
    process.env.SARA_AU6_WIKI_UI_ENABLED = '0'

    expect(getAtomicContextPageCapabilities()).toEqual({
      initiativeDetail: true,
      contactDetail: true,
      assetDetail: true,
      wikiPanel: true,
    })
  })

  it('switches the wiki page off only for the literal string false', () => {
    process.env.SARA_AU6_WIKI_UI_ENABLED = 'False'
    expect(getAtomicContextPageCapabilities().wikiPanel).toBe(false)

    process.env.SARA_AU6_WIKI_UI_ENABLED = ' false '
    expect(getAtomicContextPageCapabilities().wikiPanel).toBe(false)

    process.env.SARA_AU6_WIKI_UI_ENABLED = '0'
    expect(getAtomicContextPageCapabilities().wikiPanel).toBe(true)

    process.env.SARA_AU6_WIKI_UI_ENABLED = ''
    expect(getAtomicContextPageCapabilities().wikiPanel).toBe(true)
  })
})
