import { Card } from './Card'

export interface CardPreviewProps {
  cardTitle: string
  cardDescription: string
  sectionTitle: string
  sectionDescription: string
}

export function CardPreview({
  cardTitle,
  cardDescription,
  sectionTitle,
  sectionDescription,
}: CardPreviewProps) {
  return (
    <div>
      <Card>
        <strong>{cardTitle}</strong>
        <p>{cardDescription}</p>
      </Card>
      <section>
        <h3>{sectionTitle}</h3>
        <p>{sectionDescription}</p>
      </section>
    </div>
  )
}
