// Shared by the input schema and native reader. Ranked searches already explain how to open a full message.
export function latestBodyForm(input: {
  answerContract: string; readMode?: string; orderBy?: string; participants?: readonly { role?: string }[]
  threadRef?: string; recordRef?: string; topicTerms?: readonly string[]
}) {
  const list = input.readMode === undefined || input.readMode === 'list'
  if (list && (['research', 'explain', 'relationship'].includes(input.answerContract) ||
      input.answerContract === 'list' && input.topicTerms?.length)) return 'search'
  if (list && ['fact', 'list'].includes(input.answerContract) &&
      (input.orderBy === undefined || input.orderBy === 'newest_first') && input.participants?.length &&
      !input.participants.some(person => person.role === 'recipient') &&
      input.threadRef === undefined && input.recordRef === undefined && input.topicTerms === undefined) return 'latest'
  return 'invalid'
}

export const latestBodyExample = 'include_latest_body requires a chronological sender list, e.g. {domain:"email",read_mode:"list",answer_contract:"fact",participants:[{role:"sender",name:"Alex"}],include_latest_body:true}, or open a message by record_ref with detail and omit the flag.'
