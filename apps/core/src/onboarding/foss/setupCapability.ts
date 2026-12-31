import { getDatabase } from '../../config/database'
import { OperationError } from '../../utils/errors'
import type { FossSetupSnapshot, FossWelcomeSetupCapability } from './setupContracts'
import { applyFossSetupModelAction, readFossSetupModelState } from './setupModel'
import { completeFossSetupOwner } from './setupOwner'
import { readFossSetupProgress, type FossSetupProgress } from './setupSession'

async function load(session: string, progress: FossSetupProgress): Promise<FossSetupSnapshot> {
  const { phase, greeting, ...models } = progress.name
    ? await readFossSetupModelState(session, progress)
    : {}
  const name = progress.name ?? undefined
  const turns: FossSetupSnapshot['state']['turns'] = []
  if (name) turns.push({ id: 'setup-name', role: 'user', content: name })
  if (greeting) turns.push({ ...greeting, role: 'assistant' })

  return {
    eligible: true,
    state: {
      ...models,
      step: greeting ? 'create-owner' : name ? phase ?? 'connect-model' : 'name',
      locale: progress.locale,
      name, turns, canLeave: false, ownerEmail: progress.owner?.email,
      cardAfterTurnId: name ? 'setup-name' : undefined,
    },
  }
}

export const fossWelcomeSetupCapability: FossWelcomeSetupCapability = {
  load,
  async run(session, action) {
    const progress = await readFossSetupProgress(getDatabase(), session)
    if (!progress.name) throw new OperationError('Set a name before continuing setup.', 'FOSS_SETUP_NAME_REQUIRED', 409)

    if (action.type === 'create-owner') {
      const previous = await load(session, progress)
      if (previous.state.step !== 'create-owner') {
        throw new OperationError('The main model must answer before account creation.', 'FOSS_SETUP_GREETING_REQUIRED', 409)
      }
      await completeFossSetupOwner(session, action)
      return { ...previous, handoff: 'sign-in' }
    }

    await applyFossSetupModelAction(session, action)
    return load(session, await readFossSetupProgress(getDatabase(), session))
  },
}
