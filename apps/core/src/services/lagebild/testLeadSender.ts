/** The configured pattern identifies test senders; an absent pattern matches nothing. */
export function isTestLeadSender(sender: string): boolean {
  const pattern = process.env.SARA_TEST_LEAD_SENDER_PATTERN
  return pattern ? new RegExp(pattern, 'i').test(sender) : false
}
