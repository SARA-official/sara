'use client';

import {
  ColumnDef,
  flexRender,
  getCoreRowModel,
  useReactTable,
  PaginationState,
  createColumnHelper,
} from '@tanstack/react-table';
import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system';
import type { UiLocale } from '@/i18n/config';
import { formatDisplayDate } from '@/i18n/formats';
import { isProjectStatus, PROJECT_STATUS_BADGE } from './project-status';
import styles from './projects.module.css';

export type ProjectStatus = 'planning' | 'active' | 'on_hold' | 'completed' | 'cancelled';

export interface Project {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  status: ProjectStatus;
  start_date: string | null;
  target_end_date: string | null;
  actual_end_date: string | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface ProjectsTableProps {
  data?: Project[];
  onEdit?: (project: Project) => void;
  onDelete?: (project: Project) => void;
}

// Table meta type
interface TableMeta {
  onEdit?: (project: Project) => void;
  onDelete?: (project: Project) => void;
}

// Column definitions
const columnHelper = createColumnHelper<Project>();

function NameHead() {
  return useTranslations('boards.projects')('table.name');
}

function StatusHead() {
  return useTranslations('boards.projects')('status.label');
}

function TargetHead() {
  return useTranslations('boards.projects')('table.targetDate');
}

function CreatedHead() {
  return useTranslations('boards.projects')('table.created');
}

function ActionsHead() {
  return useTranslations('boards.projects')('table.actions');
}

export function ProjectStatusBadge({ status }: { status: string }) {
  const t = useTranslations('boards.projects');
  if (!isProjectStatus(status)) return <Badge>{status}</Badge>;
  return <Badge {...PROJECT_STATUS_BADGE[status]}>{t(`status.${status}`)}</Badge>;
}

function ProjectDate({ value }: { value: Date | string }) {
  return (
    <span className={styles.nowrap}>{formatDisplayDate(useLocale() as UiLocale, value)}</span>
  );
}

function NoDate() {
  return <span className={styles.muted}>—</span>;
}

function RowActions({ project, meta }: { project: Project; meta?: TableMeta }) {
  const t = useTranslations('boards.projects');
  return (
    <div className={styles.rowActions}>
      {meta?.onEdit && (
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          icon="action.edit"
          aria-label={t('table.edit', { name: project.name })}
          title={t('edit.title')}
          onClick={(e) => {
            e.stopPropagation();
            meta.onEdit!(project);
          }}
        />
      )}
      {meta?.onDelete && (
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          icon="action.archive"
          aria-label={t('table.archive', { name: project.name })}
          title={t('archive.title')}
          onClick={(e) => {
            e.stopPropagation();
            meta.onDelete!(project);
          }}
        />
      )}
    </div>
  );
}

const baseColumns = [
  columnHelper.accessor('name', {
    header: NameHead,
    cell: (info) => {
      const project = info.row.original;
      return (
        <div>
          <div className={styles.name}>{info.getValue()}</div>
          {project.description && (
            <div className={`${styles.muted} ${styles.description}`} title={project.description}>
              {project.description}
            </div>
          )}
        </div>
      );
    },
  }),
  columnHelper.accessor('status', {
    header: StatusHead,
    cell: (info) => <ProjectStatusBadge status={info.getValue()} />,
  }),
  columnHelper.accessor('target_end_date', {
    header: TargetHead,
    cell: (info) => {
      const date = info.getValue();
      return date ? <ProjectDate value={date} /> : <NoDate />;
    },
  }),
  columnHelper.accessor('created_at', {
    header: CreatedHead,
    cell: (info) => <ProjectDate value={info.getValue()} />,
  }),
  columnHelper.display({
    id: 'actions',
    header: ActionsHead,
    cell: (props) => (
      <RowActions
        project={props.row.original}
        meta={props.table.options.meta as TableMeta | undefined}
      />
    ),
  }),
] as ColumnDef<Project>[];

export function ProjectsTable({ data = [], onEdit, onDelete }: ProjectsTableProps) {
  const t = useTranslations('boards.projects');
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 25,
  });

  const columns: ColumnDef<Project>[] = baseColumns;

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    state: {
      pagination,
    },
    onPaginationChange: setPagination,
    pageCount: Math.ceil(data.length / pagination.pageSize),
    meta: {
      onEdit,
      onDelete,
    },
  });

  if (data.length === 0) {
    return (
      <EmptyState
        state="empty"
        icon="entity.project"
        title={t('empty.title')}
        description={t('empty.hint')}
      />
    );
  }

  const { pageIndex } = table.getState().pagination;
  const lastPage = table.getPageCount() - 1;

  return (
    <>
      <Card flush>
      <Table appearance="quiet" density="compact">
        <TableCaption visuallyHidden>{t('title')}</TableCaption>
        <TableHeader>
          {table.getHeaderGroups().map((headerGroup) => (
            <TableRow key={headerGroup.id}>
              {headerGroup.headers.map((header) => (
                <TableHead key={header.id}>
                  {header.isPlaceholder
                    ? null
                    : flexRender(header.column.columnDef.header, header.getContext())}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody
          emptyColumnCount={columns.length}
          emptyState={{ state: 'empty', title: t('empty.title'), description: t('empty.hint') }}
        >
          {table
            .getRowModel()
            .rows.slice(
              pagination.pageIndex * pagination.pageSize,
              (pagination.pageIndex + 1) * pagination.pageSize
            )
            .map((row) => (
              <TableRow key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              </TableRow>
            ))}
        </TableBody>
      </Table>
      </Card>

      {/* Pagination */}
      <div className={styles.pager}>
        <span className={styles.range}>
          {t('range', {
            from: pagination.pageIndex * pagination.pageSize + 1,
            to: Math.min((pagination.pageIndex + 1) * pagination.pageSize, data.length),
            total: data.length,
          })}
        </span>
        <div className={styles.pagerButtons}>
          <Button
            variant="neutral"
            size="sm"
            onClick={() => table.setPageIndex(0)}
            disabled={pageIndex === 0}
          >
            {t('pager.first')}
          </Button>
          <Button
            variant="neutral"
            size="sm"
            iconOnly
            icon="navigation.chevronLeft"
            aria-label={t('pager.previous')}
            onClick={() => table.previousPage()}
            disabled={!table.getCanPreviousPage()}
          />
          <Button
            variant="neutral"
            size="sm"
            iconOnly
            icon="navigation.chevronRight"
            aria-label={t('pager.next')}
            onClick={() => table.nextPage()}
            disabled={!table.getCanNextPage()}
          />
          <Button
            variant="neutral"
            size="sm"
            onClick={() => table.setPageIndex(lastPage)}
            disabled={pageIndex === lastPage}
          >
            {t('pager.last')}
          </Button>
        </div>
      </div>
    </>
  );
}
