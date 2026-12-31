'use client'

import { useState, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'

import {
  AlertDialog,
  AlertDialogContent,
  Button,
  PageHeader,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'
import { archiveProject } from '@/lib/api/projects'
import { toast } from '@/lib/toast'

import { AddProjectDialog } from './AddProjectDialog'
import { EditProjectDialog } from './EditProjectDialog'
import { ProjectsTable, Project } from './ProjectsTable'
import { isProjectStatus } from './project-status'
import styles from './projects.module.css'

interface ProjectsPageProps {
  data?: Project[]
}

interface ProjectsFilters {
  search: string
  status: string
}

export function ProjectsPage({ data = [] }: ProjectsPageProps) {
  const t = useTranslations('boards.projects')
  const router = useRouter()
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false)
  const [editingProject, setEditingProject] = useState<Project | null>(null)
  const [deleteConfirmProject, setDeleteConfirmProject] = useState<Project | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [filters, setFilters] = useState<ProjectsFilters>({
    search: '',
    status: 'all',
  })

  // Get unique statuses
  const statuses = Array.from(new Set(data.map((p) => p.status))).sort()

  // Filter data
  const filteredData = useMemo(() => {
    return data.filter((project) => {
      // Search filter
      if (filters.search) {
        const searchLower = filters.search.toLowerCase()
        const matchesSearch =
          project.name.toLowerCase().includes(searchLower) ||
          (project.description && project.description.toLowerCase().includes(searchLower))
        if (!matchesSearch) return false
      }

      // Status filter
      if (filters.status !== 'all' && project.status !== filters.status) {
        return false
      }

      return true
    })
  }, [data, filters])

  const handleResetFilters = () => {
    setFilters({
      search: '',
      status: 'all',
    })
  }

  const handleAddSuccess = () => {
    setRefreshKey((prev) => prev + 1)
    router.refresh()
  }

  const handleEditProject = (project: Project) => {
    setEditingProject(project)
  }

  const handleSaveProject = async (_updates: Partial<Project>) => {
    setEditingProject(null)
    setRefreshKey((prev) => prev + 1)
    router.refresh()
  }

  const handleDeleteProject = (project: Project) => {
    setDeleteConfirmProject(project)
  }

  const confirmDelete = async () => {
    if (!deleteConfirmProject) return
    try {
      await archiveProject(deleteConfirmProject.id, deleteConfirmProject.updated_at.toISOString())
      setDeleteConfirmProject(null)
      setRefreshKey((prev) => prev + 1)
      router.refresh()
    } catch (error) {
      console.error('Failed to archive project:', error)
      toast.error({ title: error instanceof Error ? error.message : t('archive.failed') })
    }
  }

  return (
    <div className={styles.page}>
      <PageHeader
        title={t('title')}
        description={t('intro', { count: data.length })}
        actions={
          <Button leadingIcon="action.create" size="sm" onClick={() => setIsAddDialogOpen(true)}>
            {t('add.open')}
          </Button>
        }
      />
      <div className={styles.list}>
        <div role="search" aria-label={t('filters')} className={styles.toolbar}>
          <SearchField
            id="search"
            className={styles.search}
            aria-label={t('search')}
            placeholder={t('searchPlaceholder')}
            clearLabel={t('clearSearch')}
            value={filters.search}
            onChange={(search) => setFilters({ ...filters, search })}
          />
          <div className={styles.status}>
          <Select
            value={filters.status}
            onValueChange={(status) => setFilters({ ...filters, status })}
          >
            <SelectTrigger id="status" size="sm" aria-label={t('status.label')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('status.all')}</SelectItem>
              {statuses.map((status) => (
                <SelectItem key={status} value={status}>
                  {isProjectStatus(status) ? t(`status.${status}`) : status}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          </div>
          <Button variant="ghost" size="sm" onClick={handleResetFilters}>
            {t('resetFilters')}
          </Button>
          <span className={styles.count} role="status">
            {t('found', { count: filteredData.length })}
          </span>
        </div>
        <ProjectsTable
          key={refreshKey}
          data={filteredData}
          onEdit={handleEditProject}
          onDelete={handleDeleteProject}
        />
      </div>

      {/* Add Project Dialog */}
      <AddProjectDialog
        open={isAddDialogOpen}
        onOpenChange={setIsAddDialogOpen}
        onSuccess={handleAddSuccess}
      />

      {/* Edit Dialog */}
      {editingProject && (
        <EditProjectDialog
          project={editingProject}
          open={!!editingProject}
          onOpenChange={(open) => !open && setEditingProject(null)}
          onSave={handleSaveProject}
        />
      )}

      {/* Archive Confirmation */}
      <AlertDialog
        open={!!deleteConfirmProject}
        onOpenChange={(open) => !open && setDeleteConfirmProject(null)}
      >
        {deleteConfirmProject && (
          <AlertDialogContent
            title={t('archive.title')}
            verb={t('archive.verb')}
            target={deleteConfirmProject.name}
            consequence={t('archive.consequence')}
            cancelLabel={t('cancel')}
            confirmLabel={t('archive.verb')}
            onConfirm={(event) => {
              event.preventDefault()
              void confirmDelete()
            }}
          />
        )}
      </AlertDialog>
    </div>
  )
}
