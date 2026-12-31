'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

interface SidebarNavItemProps {
  id: string
  label: string
  icon: LucideIcon
  href: string
  colorClass: string
  borderClass: string
  bgClass: string
  darkColorClass?: string
  darkBgClass?: string
  isCollapsed: boolean
}

export function SidebarNavItem({
  id,
  label,
  icon: Icon,
  href,
  colorClass,
  borderClass,
  bgClass,
  darkColorClass,
  darkBgClass,
  isCollapsed,
}: SidebarNavItemProps) {
  const pathname = usePathname()

  // Active state: prefix matching (not exact match), except for "/" which needs exact match
  const isActive = href === '/' ? pathname === '/' : pathname.startsWith(href)

  return (
    <div className="px-2.5">
      <Link
        href={href}
        className={cn(
          'w-full flex items-center p-2 rounded-xl transition-all duration-200 group relative border',
          isActive
            ? `bg-[hsl(var(--sara-color-selection-bg))] ${borderClass}`
            : 'border-transparent hover:bg-[hsl(var(--sara-color-bg-hover))] hover:border-[hsl(var(--sara-color-border-default))]'
        )}
        title={isCollapsed ? label : undefined}
      >
        {/* Icon Box - Fixed size, never moves */}
        <div
          className={cn(
            'w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 transition-colors shadow-sm border border-transparent z-10 relative',
            bgClass,
            colorClass
          )}
        >
          <Icon size={18} strokeWidth={2} />
        </div>

        {/* Label - Smooth collapse animation */}
        <span
          className={cn(
            'text-sm font-medium whitespace-nowrap overflow-hidden transition-all duration-300',
            isActive
              ? 'text-[hsl(var(--sara-color-selection-text))]'
              : 'text-[hsl(var(--sara-color-text-muted))] group-hover:text-[hsl(var(--sara-color-text-primary))]',
            isCollapsed
              ? 'opacity-0 max-w-0 ml-0 translate-x-[-10px]'
              : 'opacity-100 max-w-36 ml-2.5 translate-x-0'
          )}
        >
          {label}
        </span>
      </Link>
    </div>
  )
}
