import 'server-only'

export interface AtomicContextPageCapabilities {
  initiativeDetail: boolean
  contactDetail: boolean
  assetDetail: boolean
  wikiPanel: boolean
}

/**
 * Default-on, disabled only by an exact `"false"`.
 *
 * These two flags previously required an exact `"true"` to enable. Neither was ever set on
 * dev-preview, so `AtomicContextBoundary` never mounted on the initiative detail page or the DAM
 * page and the two AU context panels were unreachable in every running environment -- the panels
 * existed, shipped, and were invisible. Flipping the default makes the built surface the one that
 * actually renders.
 *
 * The `AU4.feature-off-rollback` gate requires a one-step feature-off, and it is preserved exactly:
 * setting the variable to `"false"` turns the panel off without a deploy, the same single step the
 * old default offered in the other direction. Anything else -- unset, empty, `"1"`, `"no"`,
 * a typo -- now leaves the panel on, which is the deliberate half of this change: an operator who
 * wants it off must say so unambiguously, and a misspelled value can no longer silently hide a
 * shipped surface the way an unset variable silently did.
 */
function explicitlyDisabled(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'false'
}

export function getAtomicContextPageCapabilities(): AtomicContextPageCapabilities {
  return {
    initiativeDetail: !explicitlyDisabled(process.env.SARA_AU4_INITIATIVE_CONTEXT_UI_ENABLED),
    // The contact route reached the AU4 raw units through the API but had no UI surface for them
    // (named): the wiki panel offers "Raw units" only when it is handed that block, and
    // the contact page was not handing it one. Same default-on rule and same one-step feature-off
    // as its initiative twin, under its own variable so either route can be switched off alone.
    contactDetail: !explicitlyDisabled(process.env.SARA_AU4_CONTACT_CONTEXT_UI_ENABLED),
    assetDetail: !explicitlyDisabled(process.env.SARA_AU4_DAM_CONTEXT_UI_ENABLED),
    // The object wiki page (AU6) ships on the same terms and reuses the same helper: the UI lane
    // wrote its own `disabledOnlyByExplicitFalse` for exactly this rule before #704 made it the
    // house default, so the duplicate helper is dropped rather than kept beside its twin.
    wikiPanel: !explicitlyDisabled(process.env.SARA_AU6_WIKI_UI_ENABLED),
  }
}
