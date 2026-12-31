import type { ContactsV2Detail } from '@/lib/api/contacts'
import { useTranslations } from 'next-intl'
import styles from './editors.module.css'
import { channelLabel, channelMarkers } from '../detail/data/format'

interface Props {
  channels: ContactsV2Detail['channels']
  postalAddresses?: readonly string[]
}

/**
 * Channels remain owned by the channel/relationship domain; this editor preserves and explains
 * them, with the same labels and markers as the Data tab's "Reachable at".
 */
export function ChannelEditor({ channels, postalAddresses = [] }: Props) {
  const t = useTranslations('crm.contactsV2.editor')
  const td = useTranslations('crm.contactsV2.detail3.data')
  return (
    <fieldset>
      <legend>{t('channels')}</legend>
      <p className={styles.hint}>{t('channelsPreserved')}</p>
      {channels.length === 0 ? <p className={styles.hint}>{t('noChannels')}</p> : null}
      <ul className={styles.channels}>
        {channels.map((channel) => (
          <li key={channel.id}>
            <span>
              {channelLabel(channel, td)}: {channel.value}
            </span>
            <span> · {channelMarkers(channel, td).join(' · ')}</span>
          </li>
        ))}
      </ul>
      {postalAddresses.length > 0 ? (
        <>
          <h3>{t('postalAddresses')}</h3>
          <ul className={styles.channels}>
            {postalAddresses.map((address, index) => (
              <li key={`${index}-${address}`} className={styles.postal}>
                {address}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p className={styles.hint}>{t('channelsOwner')}</p>
    </fieldset>
  )
}
