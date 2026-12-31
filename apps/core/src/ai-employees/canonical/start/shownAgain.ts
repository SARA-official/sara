// Is a file of the message before shown again? Yes, unless nothing of it fits or the last answer already repeats all of it.
import { shownWhole, type ShownFile } from './attachedFilesMarkdown'

const words = (text: string) => text.replace(/\s+/g, ' ').trim()

export function shownAgain(file: Pick<ShownFile, 'content' | 'picture'>, lastAnswer: string): boolean {
  if (file.picture === 'shown') return true
  const text = file.content && 'text' in file.content ? file.content.text.beginning : ''
  return Boolean(text) && !(shownWhole(file) && words(lastAnswer).includes(words(text)))
}
