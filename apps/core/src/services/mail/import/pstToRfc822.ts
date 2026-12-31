import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { simpleParser } from 'mailparser'
import type { OlmArchive, OlmArchiveMessage } from './olmToRfc822'

interface ExportedMail {
  path: string
  sourcePath: string
  folder: string
  error?: string
}

function failure(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code })
}

async function exportedMailPaths(root: string): Promise<ExportedMail[]> {
  const messages: ExportedMail[] = []
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const sourcePath = relative(root, path).split(sep).join('/')
      if (entry.isSymbolicLink()) {
        if (!/\.eml$/i.test(entry.name)) throw failure('pst_export_symlink')
        messages.push({ path, sourcePath, folder: dirname(sourcePath), error: 'pst_message_symlink' })
      } else if (entry.isDirectory()) {
        await visit(path)
      } else if (/\.eml$/i.test(entry.name)) {
        messages.push({ path, sourcePath, folder: dirname(sourcePath),
          ...(!entry.isFile() ? { error: 'pst_message_not_regular_file' } : {}) })
      }
    }
  }
  await visit(root)
  return messages.sort((left, right) => left.sourcePath < right.sourcePath ? -1 : left.sourcePath > right.sourcePath ? 1 : 0)
}

function sentFolder(folder: string): boolean {
  return folder.split('/').some(part => /^(?:Sent Items|Gesendete Elemente|Sent|Gesendet)$/i.test(part))
}

/** Only headers are needed to identify the archive account; attachment bytes are never parsed here. */
async function fromAddresses(path: string): Promise<string[]> {
  const raw = await readFile(path)
  let end = raw.indexOf('\r\n\r\n')
  let separatorLength = 4
  if (end < 0) { end = raw.indexOf('\n\n'); separatorLength = 2 }
  const headers = end < 0 ? raw : raw.subarray(0, end + separatorLength)
  const parsed = await simpleParser(headers, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true })
  return [...new Set((parsed.from?.value || []).flatMap(item => {
    const address = item.address?.trim().toLowerCase()
    return address && !/[\s<>\r\n]/.test(address) ? [address] : []
  }))]
}

/** Convert PST in a separate process; the caller owns and removes the enclosing import workdir. */
export async function openPstArchive(filePath: string, originalFilename: string): Promise<OlmArchive> {
  const inputPath = resolve(filePath)
  const outputPath = await mkdtemp(join(dirname(inputPath), 'pst-'))
  await new Promise<void>((resolveRun, reject) => {
    execFile('readpst', ['-e', '-8', '-b', '-t', 'e', '-j', '0', '-q', '-o', outputPath, inputPath], {
      cwd: outputPath,
      // The converter receives no database/provider credentials or application configuration.
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TZ: 'UTC' },
      shell: false,
    }, error => {
      if (!error) resolveRun()
      else reject(failure((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'readpst_missing' : 'readpst_failed'))
    })
  })
  const messages = await exportedMailPaths(outputPath)
  const senderFrequency = new Map<string, number>()
  for (const message of messages) {
    if (message.error || !sentFolder(message.folder)) continue
    try {
      for (const address of await fromAddresses(message.path)) {
        senderFrequency.set(address, (senderFrequency.get(address) || 0) + 1)
      }
    } catch {
      // The same unreadable/unparseable entry remains counted and is yielded as a visible failure.
      message.error = 'pst_message_header_read_failed'
    }
  }
  const ranked = [...senderFrequency].sort((left, right) => right[1] - left[1] ||
    (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
  // With no usable Sent sender, the literal filename is the account identity/label, never a fake mailbox.
  const accountAddress = ranked[0]?.[0] || basename(originalFilename)
  if (!accountAddress.trim()) throw failure('pst_account_filename_missing')
  return {
    expectedTotal: messages.length,
    accountAddresses: messages.length ? [accountAddress] : [],
    close: () => { /* No persistent handles; MailImportService removes its private workdir. */ },
    async *messages(startCursor = 0): AsyncGenerator<OlmArchiveMessage> {
      if (!Number.isInteger(startCursor) || startCursor < 0 || startCursor > messages.length) {
        throw failure('pst_cursor_invalid')
      }
      for (let index = startCursor; index < messages.length; index += 1) {
        const item = messages[index]!
        const identity = {
          cursor: index + 1, sourcePath: item.sourcePath, accountAddress,
          folder: item.folder === '.' ? '' : item.folder,
          flags: [] as string[], previewOnly: false, xmlBodyAbsent: false,
          sourcePreserved: true, attachmentsAbsentInExport: 0,
        }
        if (item.error) { yield { ...identity, sourcePreserved: false, error: item.error }; continue }
        try {
          yield { ...identity, rfc822: await readFile(item.path) }
        } catch {
          yield { ...identity, sourcePreserved: false, error: 'pst_message_read_failed' }
        }
      }
    },
  }
}
