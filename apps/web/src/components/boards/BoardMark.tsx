import { useId, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Alert, Button, Input, Label, SaraIcon, type IconName } from '@/design-system'
import styles from './BoardDirectory.module.css'

const icons = [
  'entity.project',
  'entity.initiative',
  'entity.task',
  'entity.company',
  'entity.workflow',
  'entity.note',
] as const satisfies readonly IconName[]
export type Mark = { icon?: (typeof icons)[number]; color?: string; image?: string }
export function readMark(value: unknown): Mark {
  const data = (value ?? {}) as Mark
  return {
    icon: data.icon && icons.includes(data.icon) ? data.icon : undefined,
    color: data.color && /^#[a-f0-9]{6}$/i.test(data.color) ? data.color : undefined,
    image:
      typeof data.image === 'string' && /^data:image\/(webp|png|jpeg);base64,/.test(data.image)
        ? data.image
        : undefined,
  }
}

export function BoardMark({ mark }: { mark: Mark }) {
  const rgb = mark.color ? parseInt(mark.color.slice(1), 16) : 0
  const luminance = [16, 8, 0].reduce((sum, shift, i) => {
    const c = ((rgb >> shift) & 255) / 255
    return (
      sum + [0.2126, 0.7152, 0.0722][i]! * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    )
  }, 0)
  return (
    <span
      aria-hidden="true"
      className={styles.mark}
      style={{
        backgroundColor: mark.color,
        backgroundImage: mark.image ? 'url("' + mark.image + '")' : undefined,
        color: mark.color ? (luminance > 0.179 ? 'black' : 'white') : undefined,
      }}
    >
      {!mark.image && <SaraIcon decorative name={mark.icon ?? 'entity.project'} />}
    </span>
  )
}

export function BoardMarkPicker({ mark, change }: { mark: Mark; change: (value: Mark) => void }) {
  const t = useTranslations('boards.directory')
  const id = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const [failed, setFailed] = useState(false)
  async function upload(file: File) {
    setFailed(false)
    try {
      const photo = await createImageBitmap(file)
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 96
      const side = Math.min(photo.width, photo.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Image decoder unavailable')
      ctx.drawImage(
        photo,
        (photo.width - side) / 2,
        (photo.height - side) / 2,
        side,
        side,
        0,
        0,
        96,
        96
      )
      photo.close()
      change({ ...mark, image: canvas.toDataURL('image/webp', 0.82) })
    } catch {
      setFailed(true)
    }
  }
  return (
    <div className={styles.picker}>
      <Label htmlFor={id}>{t('appearance')}</Label>
      <div className={styles.controls}>
        <BoardMark mark={mark} />
        {icons.map((icon, index) => (
          <Button
            key={icon}
            type="button"
            variant="ghost"
            appearance="toolbar"
            aria-label={t('icons.' + index)}
            iconOnly
            icon={icon}
            aria-pressed={!mark.image && (mark.icon ?? icons[0]) === icon}
            onClick={() => change({ icon, color: mark.color })}
          />
        ))}
        <div className={styles.colorField}>
          <Input
            id={id}
            type="color"
            size="sm"
            aria-label={t('color')}
            value={mark.color ?? '#1a1d21'}
            onChange={(event) => change({ icon: mark.icon, color: event.target.value })}
          />
        </div>
        <Button
          type="button"
          variant="neutral"
          size="sm"
          leadingIcon="action.upload"
          onClick={() => fileRef.current?.click()}
        >
          {t('image')}
        </Button>
        <input
          hidden
          ref={fileRef}
          aria-label={t('image')}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void upload(file)
          }}
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          icon="action.retry"
          aria-label={t('reset')}
          title={t('reset')}
          onClick={() => {
            setFailed(false)
            change({})
          }}
        />
      </div>
      {failed && (
        <Alert tone="danger" density="compact" icon="status.danger" description={t('imageError')} />
      )}
    </div>
  )
}
