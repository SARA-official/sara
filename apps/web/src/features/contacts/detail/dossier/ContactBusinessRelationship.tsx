'use client'

import { useEffect, useState } from 'react'
import { useLocale } from 'next-intl'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  Button,
  Field,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
} from '@/design-system'
import {
  BUSINESS_RELATIONSHIPS,
  BusinessRelationshipError,
  businessRelationshipLabel,
  contactBusinessRelationship,
  type BusinessRelationship,
  type BusinessRelationshipRead,
} from '@/lib/api/contact-business-relationship'
import { invalidateContactEnrichment } from '@/lib/queries/contacts-relations'
import { DetailCard, LoadingRows } from '../DetailBlocks'
import styles from '../detail.module.css'
import local from './dossier.module.css'

/** The select cannot carry an empty value; this word stands for "not recorded" and is never sent. */
const NOT_RECORDED = 'none'

/** The native relationship is editable even when the generated wiki page is unavailable. */
export function ContactBusinessRelationship({
  contactId,
  scope,
}: {
  contactId: string
  scope: { tenant_id: string; principal_id: string }
}) {
  const locale = useLocale()
  const de = locale.startsWith('de')
  const client = useQueryClient()
  const key = [
    'contact-business-relationship',
    scope.tenant_id,
    scope.principal_id,
    contactId,
  ] as const
  const [selected, setSelected] = useState<BusinessRelationship | null>(null)
  const scoped = (result: BusinessRelationshipRead) => {
    if (
      result.scope.tenant_id !== scope.tenant_id ||
      result.scope.principal_id !== scope.principal_id
    )
      throw new Error('Contact scope changed')
    return result
  }
  const read = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => scoped(await contactBusinessRelationship(contactId, { signal })),
    retry: false,
  })
  useEffect(() => {
    if (read.data) setSelected(read.data.business_relationship)
  }, [read.data])
  const write = useMutation({
    mutationFn: async () => {
      if (!read.data?.can_write) throw new BusinessRelationshipError(403)
      return scoped(
        await contactBusinessRelationship(
          contactId,
          {},
          {
            business_relationship: selected,
            expected_version: read.data.record_version,
          }
        )
      )
    },
    onSuccess: async (result) => {
      client.setQueryData(key, result)
      await invalidateContactEnrichment(client, scope, contactId)
    },
    onError: () => {
      void read.refetch()
    },
  })
  return (
    <DetailCard
      title={de ? 'Beziehung' : 'Relationship'}
      className={`${styles.single} ${local.relationship}`}
    >
      {read.isPending ? (
        <LoadingRows label={de ? 'Beziehung' : 'Relationship'} />
      ) : read.isError || !read.data ? (
        <StateNotice
          kind="error"
          message={
            de
              ? 'Die Beziehung konnte nicht geladen werden.'
              : 'The relationship could not be loaded.'
          }
          action={{
            label: de ? 'Erneut versuchen' : 'Try again',
            onAction: () => void read.refetch(),
          }}
        />
      ) : read.data.can_write ? (
        <form
          className={local.relationshipForm}
          onSubmit={(event) => {
            event.preventDefault()
            if (!write.isPending) write.mutate()
          }}
        >
          <div className={local.relationshipField}>
            <Select
              value={selected ?? NOT_RECORDED}
              disabled={write.isPending}
              onValueChange={(value) => {
                write.reset()
                setSelected(value === NOT_RECORDED ? null : (value as BusinessRelationship))
              }}
            >
              <Field
                className={local.fieldFill}
                label={de ? 'Beziehung zum Arbeitsbereich' : 'Relationship to this workspace'}
              >
                <SelectTrigger size="sm" fill>
                  <SelectValue />
                </SelectTrigger>
              </Field>
              <SelectContent>
                <SelectItem value={NOT_RECORDED}>
                  {businessRelationshipLabel(null, locale)}
                </SelectItem>
                {BUSINESS_RELATIONSHIPS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {businessRelationshipLabel(value, locale)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            type="submit"
            size="sm"
            loading={write.isPending}
            disabled={selected === read.data.business_relationship}
          >
            {de ? 'Speichern' : 'Save'}
          </Button>
        </form>
      ) : (
        <p>{businessRelationshipLabel(read.data.business_relationship, locale)}</p>
      )}
      {write.isSuccess ? (
        <p role="status" className={styles.muted}>
          {de
            ? 'Gespeichert. Die Änderung steht in der Historie.'
            : 'Saved. The change is recorded in history.'}
        </p>
      ) : null}
      {write.isError ? (
        <Alert tone="danger" density="compact">
          {write.error instanceof BusinessRelationshipError && write.error.status === 409
            ? de
              ? 'Der Kontakt wurde inzwischen geändert. Bitte erneut prüfen und speichern.'
              : 'The contact changed. Review it and save again.'
            : de
              ? 'Die Beziehung konnte nicht gespeichert werden.'
              : 'The relationship could not be saved.'}
        </Alert>
      ) : null}
    </DetailCard>
  )
}
