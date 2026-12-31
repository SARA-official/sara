import { Button } from '../../primitives/Button'
import { ItemCard } from './ItemCard'

export function ItemCardPreview({ title, body, actionLabel, defaultLabel, compactLabel }: { title: string; body: string; actionLabel: string; defaultLabel: string; compactLabel: string }) {
  return (
    <div>
      <ItemCard kicker={defaultLabel} title={title} actions={<Button size="sm">{actionLabel}</Button>}>
        <p>{body}</p>
      </ItemCard>
      <ItemCard typography="compact" kicker={compactLabel} title={title} actions={<Button size="sm">{actionLabel}</Button>}>
        <p>{body}</p>
      </ItemCard>
      <ItemCard
        typography="compact"
        layout="brief"
        tone="attention"
        kicker={compactLabel}
        title={title}
        decisionQuestion={body}
        decisionActions={<><Button size="sm" compactPadding variant="secondary">{actionLabel}</Button><Button size="sm" compactPadding variant="secondary">{defaultLabel}</Button></>}
        actions={<><Button size="sm" compactPadding variant="neutral">{actionLabel}</Button><Button size="sm" compactPadding variant="neutral">{compactLabel}</Button></>}
      />
    </div>
  )
}
