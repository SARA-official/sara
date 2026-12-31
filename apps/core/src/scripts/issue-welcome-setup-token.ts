import { closeDatabase, suppressDatabaseQueryLog } from '../config/database'
import { getPlatformAdminRoleDatabase } from '../config/database-runtime'
import { provisionFossInstallation } from '../onboarding/foss/installationIdentity'
import { isFossWelcomeInstallation, issueFossSetupToken, setupUnavailable } from '../onboarding/foss/setupSession'
import { openSetupDestination, setupLaunchFileLocation, writeSetupLaunchForm } from '../onboarding/foss/setupLaunchForm'
import { OperationError } from '../utils/errors'

async function main() {
  if (!isFossWelcomeInstallation()) throw setupUnavailable()
  const flags = process.argv.slice(2)
  if (flags.length > 1 || (flags.length === 1 && flags[0] !== '--recover')) throw setupUnavailable()
  const publicUrl = new URL(process.env.PUBLIC_URL ?? '')
  if (publicUrl.href !== `${publicUrl.origin}/` ||
      (publicUrl.protocol !== 'https:' &&
       !(publicUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)))) {
    throw setupUnavailable()
  }
  suppressDatabaseQueryLog()
  let result: Awaited<ReturnType<typeof issueFossSetupToken>>
  try {
    result = await issueFossSetupToken(getPlatformAdminRoleDatabase(), provisionFossInstallation, flags.length === 1)
  } finally {
    await closeDatabase()
  }
  switch (result.kind) {
    case 'issued': {
      const file = await writeSetupLaunchForm(publicUrl.origin, result.token)
      const opened = await openSetupDestination(file)
      process.stdout.write(`${setupLaunchFileLocation(file, opened)}\n`)
      return
    }
    case 'active-session':
    case 'claimed': {
      const path = result.kind === 'active-session' ? '/welcome' : '/login'
      const url = new URL(path, publicUrl).href
      await openSetupDestination(url)
      process.stdout.write(`${url}\n`)
      return
    }
    case 'issued-already':
      process.stdout.write('Open the previously issued setup file. If it is lost, run scripts/foss/start onboarding --recover.\n')
  }
}

main().catch((error: unknown) => {
  const message = error instanceof OperationError && error.code === 'FOSS_SETUP_LEGACY_AUTH_TRIGGER'
    ? 'Could not start setup. The installation uses the legacy public.handle_new_user trigger on auth.users. Use the supported fresh Schema V1 installation.'
    : error instanceof OperationError && error.code === 'FOSS_SETUP_PUBLIC_SIGNUP_OPEN'
      ? 'Could not start setup. Set GOTRUE_DISABLE_SIGNUP=true and disable anonymous sign-ins on the installation Auth service.'
    : error instanceof OperationError && error.code === 'FOSS_SETUP_BUSY'
      ? 'Setup is busy. Wait for the active operation to finish, then repeat the command.'
      : 'Could not start setup. Check the FOSS installation, its host database access and Supabase. Use onboarding --recover if launch file creation was interrupted.'
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
})
