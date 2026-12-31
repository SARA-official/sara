import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { setTimeout as pause } from 'node:timers/promises'
import { resetFossAccountPassword } from '../onboarding/foss/accountPassword'
import { OperationError } from '../utils/errors'

function cancelled() {
  return new OperationError('Cancelled. Nothing was changed.', 'FOSS_PASSWORD_RESET_CANCELLED', 409)
}

/** Throws away what was typed while the command was starting. It must not count as the password. */
async function discardEarlyInput() {
  let isCancelled = false
  const discard = (typed: Buffer) => { isCancelled ||= typed.includes(3) }
  process.stdin.setRawMode(true)
  process.stdin.on('data', discard)
  await pause(200)
  process.stdin.off('data', discard)
  if (isCancelled) throw cancelled()
}

/** Reads both lines from the terminal without showing them. */
async function askPassword(): Promise<string> {
  await discardEarlyInput()
  const terminal = createInterface({
    input: process.stdin, output: new Writable({ write: (_chunk, _encoding, done) => done() }), terminal: true, historySize: 0,
  })
  const ask = (question: string) => new Promise<string>((resolve, reject) => {
    process.stdout.write(question)
    terminal.once('close', () => reject(cancelled()))
    terminal.question('', answer => {
      process.stdout.write('\n')
      resolve(answer)
    })
  })
  terminal.on('SIGINT', () => terminal.close())
  try {
    for (;;) {
      const password = await ask('New password: ')
      if (password === await ask('Repeat the new password: ')) return password
      process.stdout.write('The two entries differ. Try again.\n')
    }
  } finally {
    terminal.close()
  }
}

async function main() {
  // The Auth client prints whole request errors by itself. Only our own sentences belong on this terminal.
  console.error = () => undefined
  const [email, ...rest] = process.argv.slice(2)
  if (!email || rest.length) throw new OperationError('Usage: scripts/foss/start reset-password <email>', 'FOSS_PASSWORD_RESET_USAGE', 400)
  const { awaitsConfirmation } = await resetFossAccountPassword(email, askPassword)
  process.stdout.write('The new password is set and the old one no longer works. All sessions of this account have ended.\n' +
    'A browser that is still open gets no more data after 15 seconds at most.\n')
  if (awaitsConfirmation) process.stdout.write('This account has not confirmed its email address yet. It can sign in after that.\n')
}

main().catch((error: unknown) => {
  // An unexpected error may carry request details, so only our own sentences are printed.
  process.stderr.write(`${error instanceof OperationError && error.code !== 'FOSS_SETUP_OWNER_UNAVAILABLE' ? error.message
    : 'The Auth service of this installation did not answer. Check SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and that the service runs.'}\n`)
  process.exitCode = 1
})
