import { describe, expect, it } from 'vitest'
import { messageReplyFields } from './messageReply'
const address = (email: string) => ({ email })
const own = 'sara.test_user@gmail.com'
const base = { from_addr: address('sender@example.test'), reply_to_addrs: [],
  to_addrs: [address(own)], cc_addrs: [], subject: 'TEST 8.39 original' }
describe('TEST 8.39 Core reply envelope', () => {
  it('prefers Reply-To over From', () => {
    expect(messageReplyFields({ ...base, reply_to_addrs: [address('reply@example.test')] }, own, 'reply').to_addrs)
      .toEqual([address('reply@example.test')])
  })
  it('includes To and Cc in reply-all, with no Bcc inference', () => {
    expect(messageReplyFields({ ...base, to_addrs: [address(own), address('other@example.test')], cc_addrs: [address('copy@example.test')] }, own, 'reply_all'))
      .toMatchObject({ to_addrs: [address('sender@example.test'), address('other@example.test')], cc_addrs: [address('copy@example.test')], bcc_addrs: [] })
  })
  it('removes the sending account from To/Cc and deduplicates across both', () => {
    expect(messageReplyFields({ ...base, cc_addrs: [address(own), address('sender@example.test')] }, own, 'reply_all'))
      .toMatchObject({ to_addrs: [address('sender@example.test')], cc_addrs: [] })
  })
  it('uses Gmail own-address normalization for plus/googlemail/dot aliases', () => {
    expect(messageReplyFields({ ...base, to_addrs: [address('s.a.r.a.t.e.s.t._.u.s.e.r+test839@googlemail.com')] }, own, 'reply_all').to_addrs)
      .toEqual([address('sender@example.test')])
  })
  it('does not treat a Microsoft account domain as all owned addresses', () => {
    expect(messageReplyFields({ ...base, to_addrs: [address('owner+test839@example.test'), address('other@example.test')] }, 'owner@example.test', 'reply_all').to_addrs)
      .toEqual([address('sender@example.test'), address('other@example.test')])
  })
  it('adds Re once and permits an intentional self reply while stripping reply-all self recipients', () => {
    const message = { ...base, from_addr: address(own), subject: 'Re: AW: TEST 8.39 original' }
    expect(messageReplyFields(message, own, 'reply')).toMatchObject({ subject: 'Re: TEST 8.39 original', to_addrs: [address(own)] })
    expect(messageReplyFields(message, own, 'reply_all').to_addrs).toEqual([])
  })
})
