/**
 * The credentials and connections screens never said which workspace they act on.
 *
 * `IntegrationSettings mode="workspace"` edits tenant-scoped OAuth applications and provider keys,
 * and `mode="account"` connects personal mailboxes into whichever workspace is active — and neither
 * named it. An admin who belongs to more than one workspace could rotate the wrong tenant's OAuth
 * client, or connect a mailbox into a workspace they did not mean, with nothing on screen to
 * contradict them. The workspace switcher is elsewhere in the shell, so the only cue was memory.
 *
 * Pure on purpose: which text appears for which state is the part worth pinning, and it is
 * testable without rendering or mocking `fetch`.
 */

export interface WorkspaceScope {
  id?: string | null
  name?: string | null
}

export type WorkspaceScopeLabel =
  | { state: 'named'; label: string; title: string }
  | { state: 'unnamed'; label: string; title: string }
  | { state: 'unknown'; label: string; title: string }

/**
 * Describes the workspace these settings apply to.
 *
 * `unknown` is deliberately distinct from a name. If the workspace cannot be determined, the screen
 * must say so rather than render an empty space that reads as "no workspace involved" — these
 * settings always act on some tenant, and a blank label would be the quiet kind of wrong this
 * repository keeps paying for.
 */
export function describeWorkspaceScope(
  scope: WorkspaceScope | null | undefined
): WorkspaceScopeLabel {
  const name = scope?.name?.trim() || ''
  const id = scope?.id?.trim() || ''

  if (name) {
    return {
      state: 'named',
      label: name,
      // The id disambiguates two workspaces sharing a name, which is exactly when this matters.
      title: id ? `${name} · ${id}` : name,
    }
  }

  if (id) {
    return {
      state: 'unnamed',
      label: id,
      title: id,
    }
  }

  return {
    state: 'unknown',
    label: 'workspace not identified',
    title: 'The active workspace could not be determined; these settings still act on one.',
  }
}
