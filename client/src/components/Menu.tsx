import { t } from '../locale.js'
import { useEffect, useRef, useState } from 'react'
import { Icon } from './Icon'

export interface MenuItem {
  label: string
  onClick: () => void
  icon?: Parameters<typeof Icon>[0]['name']
  danger?: boolean
  divider?: boolean
  selected?: boolean
  children?: MenuItem[]
}

interface MenuProps {
  x: number
  y: number
  items: MenuItem[]
  sheet?: boolean
  anchored?: boolean
  closeOnEscape?: boolean
  onClose: () => void
}

/** A small context menu anchored at a screen position. */
export function Menu({ x, y, items, sheet, anchored, closeOnEscape = true, onClose }: MenuProps) {
  const ref = useRef<HTMLDivElement | null>(null)
  const submenuRef = useRef<HTMLDivElement | null>(null)
  const [submenu, setSubmenu] = useState<{ label: string; top: number; flip: boolean; anchor: HTMLButtonElement }>()
  const asSheet = !anchored && (sheet || window.innerWidth < 660)
  const active = items.find((item) => item.label === submenu?.label)
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (submenu && (e.key === 'Escape' || e.key === 'ArrowLeft' && submenuRef.current?.contains(document.activeElement))) {
        e.preventDefault()
        setSubmenu(undefined)
        requestAnimationFrame(() => submenu.anchor.focus())
      } else if (closeOnEscape && e.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [onClose, closeOnEscape, submenu])
  const left = Math.max(5, Math.min(x, window.innerWidth - 240))
  const top = Math.max(5, Math.min(y, window.innerHeight - items.length * 40 - 20))
  const openSubmenu = (item: MenuItem, anchor: HTMLButtonElement, focus = false) => {
    const parent = ref.current?.getBoundingClientRect()
    if (!parent || !item.children) return
    const anchorTop = anchor.getBoundingClientRect().top
    const height = Math.min(item.children.length * 39 + 25, window.innerHeight - 20)
    setSubmenu({ label: item.label, top: Math.min(anchorTop, window.innerHeight - height - 8) - parent.top,
      flip: parent.right + 224 > window.innerWidth, anchor })
    if (focus) requestAnimationFrame(() => submenuRef.current?.querySelector('button')?.focus())
  }
  const rows = (entries: MenuItem[]) => entries.map((item) => (
    <div key={item.label}>
      {item.divider && <div className="menu-divider" />}
      <button type="button" role={item.selected === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={item.selected}
        aria-haspopup={item.children ? 'menu' : undefined} aria-expanded={item.children ? item.label === active?.label : undefined}
        className={`menu-item${item.danger ? ' is-danger' : ''}`}
        onPointerEnter={(event) => { if (item.children && !asSheet && event.pointerType === 'mouse') openSubmenu(item, event.currentTarget) }}
        onKeyDown={(event) => { if (item.children && event.key === 'ArrowRight') { event.preventDefault(); openSubmenu(item, event.currentTarget, true) } }}
        onClick={(event) => {
          if (item.children) { openSubmenu(item, event.currentTarget, event.detail === 0 || asSheet); return }
          onClose()
          item.onClick()
        }}>
        {item.icon && <Icon name={item.icon} size={16} />}<span>{item.label}</span>
        {item.children && <span className="menu-trailing"><Icon name="next" size={15} /></span>}
      </button>
    </div>
  ))
  return (
    <div className={asSheet ? 'context-sheet-scrim' : undefined}><div ref={ref} className={asSheet ? 'menu context-sheet' : 'menu'} style={asSheet ? undefined : { left, top }} role="menu">
      <div hidden={asSheet && !!active}>{rows(items)}</div>
      {submenu && active?.children && <div ref={submenuRef} role="menu" aria-label={active.label}
        className={asSheet ? 'submenu-sheet' : `menu menu-submenu${submenu.flip ? ' opens-left' : ''}`}
        style={asSheet ? undefined : { top: submenu.top }}>
        {asSheet && <button className="menu-item" type="button" role="menuitem" onClick={() => { setSubmenu(undefined); requestAnimationFrame(() => submenu.anchor.focus()) }}>
          <Icon name="back" size={16} />{t("Back", "返回")}
        </button>}
        {rows(active.children)}
      </div>}
    </div></div>
  )
}
