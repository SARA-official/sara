import { describe, expect, it } from 'vitest'
import { channelValues, defaultMapping, mapFields, rowError } from './service'

describe('contact file import review', () => {
  it('maps common CSV and vCard headings to explicit fields', () => {
    expect(defaultMapping(['Given Name', 'Family Name', 'E-mail', 'Telephone', 'Company'])).toEqual(
      {
        'Given Name': 'first_name',
        'Family Name': 'last_name',
        'E-mail': 'email',
        Telephone: 'phone',
        Company: 'organization',
      }
    )
    expect(defaultMapping(['first_name', 'last_name', 'email'])).toEqual({
      first_name: 'first_name',
      last_name: 'last_name',
      email: 'email',
    })
  })

  it('rejects rows without confirmed names or a usable channel', () => {
    expect(rowError({ first_name: 'Ada', email: 'ada@example.test' })).toBe(
      'First and last name are required'
    )
    expect(rowError({ first_name: 'Ada', last_name: 'Lovelace' })).toBe(
      'Email or phone is required'
    )
    expect(rowError({ first_name: 'Ada', last_name: 'Lovelace', email: 'invalid' })).toBe(
      'Invalid email address'
    )
    expect(
      rowError({ first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.test' })
    ).toBeNull()
  })

  it('maps Google and Outlook exports completely, every address and number included', () => {
    expect(
      defaultMapping([
        'Name Prefix',
        'Given Name',
        'Family Name',
        'Name Suffix',
        'Nickname',
        'E-mail 1 - Value',
        'E-mail 2 - Value',
        'Phone 1 - Value',
        'Mobile Phone',
        'Organization 1 - Name',
        'Organization 1 - Title',
        'Notes',
        'Company',
      ])
    ).toEqual({
      'Name Prefix': 'title_before',
      'Given Name': 'first_name',
      'Family Name': 'last_name',
      'Name Suffix': 'title_after',
      Nickname: 'nickname',
      'E-mail 1 - Value': 'email',
      'E-mail 2 - Value': 'email',
      'Phone 1 - Value': 'phone',
      'Mobile Phone': 'phone',
      'Organization 1 - Name': 'organization',
      'Organization 1 - Title': 'role',
      Notes: 'notes',
      // A second company column is not guessed into the same single field.
    })
  })

  it('keeps several channel columns in file order, once each, and validates every address', () => {
    const fields = mapFields(
      {
        row: 2,
        values: {
          a: 'Ada',
          b: 'Lovelace',
          m1: 'ADA@Work.test',
          m2: '',
          m3: 'ada@home.test',
          m4: 'ada@work.test',
          t1: '+43 1',
        },
      },
      {
        a: 'first_name',
        b: 'last_name',
        m1: 'email',
        m2: 'email',
        m3: 'email',
        m4: 'email',
        t1: 'phone',
      }
    )
    expect(fields).toEqual({
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@work.test',
      email_2: 'ada@home.test',
      phone: '+43 1',
    })
    expect(channelValues(fields, 'email')).toEqual(['ada@work.test', 'ada@home.test'])
    expect(rowError({ ...fields, email_2: 'not-an-address' })).toBe('Invalid email address')
    expect(rowError({ ...fields, linkedin_url: 'https://evil.test/in/ada' })).toBe(
      'Invalid LinkedIn URL'
    )
    expect(rowError(fields)).toBeNull()
  })
})
