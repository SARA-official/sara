import { getSupabaseServiceClient } from '../../lib/auth'
import { OperationError } from '../../utils/errors'
import {
  findAuthIdentity, fossPasswordSchema, hasEmail, installationMetadataKey, isActivatedOwner, isBanned, isFossWelcomeInstallation,
} from './authIdentity'

function refuse(message: string): never {
  throw new OperationError(message, 'FOSS_PASSWORD_RESET_REFUSED', 409)
}

/**
 * Only the host command may call this; it has no HTTP route. The password never appears in a message.
 * Auth drops every session of the account when an administrator sets its password.
 */
export async function resetFossAccountPassword(
  email: string, askPassword: () => Promise<string>,
): Promise<{ awaitsConfirmation: boolean }> {
  if (!isFossWelcomeInstallation()) refuse('This command works only in a self-hosted SARA installation.')
  // The installer left its technical account in the Auth service of this installation and in no other one.
  const installation = await findAuthIdentity(user => Boolean(user.app_metadata?.[installationMetadataKey]))
  if (!installation) refuse('SUPABASE_URL does not point to the Auth service of a self-hosted SARA that was set up. Nothing was changed.')

  const user = await findAuthIdentity(hasEmail(email.trim().toLowerCase()))
  if (!user || user.id === installation.id) refuse(`There is no account with the address ${email.trim()}.`)
  if (isBanned(user)) {
    refuse('This account is locked, a new password would not open it. If the first setup is not finished, run scripts/foss/start onboarding --recover.')
  }

  const password = await askPassword()
  if (!fossPasswordSchema.safeParse(password).success) {
    refuse('The password needs at least 12 characters with an upper case letter, a lower case letter, a digit and a special character. Nothing was changed.')
  }
  const { data, error } = await getSupabaseServiceClient().auth.admin.updateUserById(user.id, {
    password,
    // The installation vouches for its first account. Everybody else confirms their address as before.
    ...(isActivatedOwner(user) ? { email_confirm: true } : {}),
  })
  if (error?.status && error.status >= 400 && error.status < 500) {
    refuse(`The Auth service did not accept the new password (${error.code ?? error.status}). The old one still applies.`)
  }
  // Auth may have saved the password before the connection broke.
  if (error || !data.user) refuse('The Auth service gave no clear answer. It is not certain which password applies now. Run the command again.')
  return { awaitsConfirmation: !data.user.email_confirmed_at }
}
