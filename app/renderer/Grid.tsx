import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { mediaUrl, type GalleryItem, type SourceId } from '../shared/api.ts'
import { clock, dayLabel, wall } from './format.ts'
import * as I from './icons.tsx'
import { TextMarks } from './TextMarks.tsx'
import { layoutGrid, markAt, monthMarks, planTimeline, rowOf, SIDE, tilesInBox, visibleRows, type MonthMark, type View } from './layout.ts'

export interface GridProps {
  source: SourceId
  items: GalleryItem[]
  view: View
  zoom: number
  selected: Set<string>
  /** Item to bring into view when the list or view changes. Null: the newest. */
  scrollTo: string | null
  onSelect: (index: number, mode: 'only' | 'toggle' | 'range' | 'range-add') => void
  /** A day, month or year header's Select: adds that block, or takes it out when all of it is selected. */
  onSelectRange: (start: number, end: number) => void
  /** The selection a drag across the tiles made. */
  onSelectKeys: (keys: Set<string>) => void
  onSelectAll: () => void
  onClear: () => void
  onOpen: (index: number) => void
  /** Years and Months are overviews. A click goes to that item in Days. */
  onDrill: (index: number) => void
  /**
   * Selection mode, as on the phone: a click opens a photo unless the Select
   * button (or Ctrl, Shift or Ctrl+A) turned selection on.
   */
  selecting: boolean
  onStartSelecting: () => void
  /** The keyboard focus moved to this item, for the info panel. */
  onFocusKey?: (key: string | null) => void
  /** Room under the glass toolbar above, and the glass bars below; photos scroll beneath both. */
  insetTop?: number
  insetBottom?: number
  /** Right click on a tile. */
  onContextMenu?: (index: number, e: React.MouseEvent) => void
  /** A timeline of years and months beside the photos, to jump through time (items in capture order). */
  timeline?: boolean
  /**
   * Where a fresh list opens: at the end (the newest photos, like the phone's
   * library) or at the top (search results, best match first).
   */
  startAt?: 'end' | 'top'
  /** A phone page can prepend older items while the user is already browsing. */
  preserveAnchor?: boolean
}

/** How far the pointer moves before a press becomes a selection drag. */
const DRAG_START = 6
/** Within this of the top or bottom, a selection drag scrolls the grid. */
const EDGE = 56

/** Room kept beside the tiles for the timeline. */
const RAIL = 58

const OVERSCAN = 800

/**
 * Square tiles in a virtual list. Only rows near the viewport exist in the
 * page, so 50,000 items cost the same as 500. Images load as their rows
 * appear and the browser drops them as they leave.
 */
export function Grid(props: GridProps) {
  const { items, view, zoom, selected, scrollTo } = props
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [viewport, setViewport] = useState({ top: 0, height: 800 })
  const focus = useRef<number | null>(null)
  const [focusIndex, setFocusIndex] = useState<number | null>(null)
  const moveFocus = (index: number | null) => {
    focus.current = index
    setFocusIndex(index)
    props.onFocusKey?.(index === null ? null : (items[index]?.key ?? null))
  }

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth)
      setViewport({ top: el.scrollTop, height: el.clientHeight })
    })
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  const insetTop = props.insetTop ?? 0
  const insetBottom = props.insetBottom ?? 0
  const wantTimeline = !!props.timeline && items.length > 1
  const layout = useMemo(
    () => layoutGrid(items, view, wantTimeline ? Math.max(0, width - RAIL) : width, zoom, { top: insetTop, bottom: insetBottom }),
    [items, view, width, zoom, insetTop, insetBottom, wantTimeline],
  )
  const marks = useMemo(() => (wantTimeline ? monthMarks(items, layout.rows) : []), [wantTimeline, items, layout])
  // Worth showing when there is somewhere to go: more than two screens, and more than one month.
  const timeline = wantTimeline && marks.length > 1 && layout.height > viewport.height * 2

  // Keep the same item in view across zoom and resize, and start at the
  // newest photo (the bottom) like the phone does.
  const anchor = useRef<string | null>(null)
  const lastView = useRef(view)
  useLayoutEffect(() => {
    const el = box.current
    if (!el || !width) return
    // A tab change starts at the newest photos. Zoom and resize keep the place.
    if (lastView.current !== view) anchor.current = null
    lastView.current = view
    const key = scrollTo ?? anchor.current
    const index = key ? items.findIndex((it) => it.key === key) : -1
    const row = index >= 0 ? rowOf(layout.rows, index) : null
    el.scrollTop = row ? Math.max(0, row.top - el.clientHeight / 3) : props.startAt === 'top' ? 0 : el.scrollHeight
    setViewport({ top: el.scrollTop, height: el.clientHeight })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, scrollTo])

  const frame = useRef(0)
  // A scroll frame still pending when the grid goes away is dropped.
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  const onScroll = useCallback(() => {
    markScrolling()
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      const el = box.current
      if (!el) return
      setViewport({ top: el.scrollTop, height: el.clientHeight })
      // Remember the item at the top third, for the next relayout.
      const rows = visibleRows(layout.rows, el.scrollTop + el.clientHeight / 3, el.scrollTop + el.clientHeight / 3 + 1)
      const r = rows.find((x) => x.kind === 'tiles') ?? rows[0]
      anchor.current = r ? (items[r.start]?.key ?? null) : null
    })
  }, [layout, items])

  useEffect(() => {
    if (!props.preserveAnchor) anchor.current = null
    focus.current = null
    setFocusIndex(null)
  }, [items, props.preserveAnchor])

  const rows = visibleRows(layout.rows, viewport.top - OVERSCAN, viewport.top + viewport.height + OVERSCAN)
  const overview = view === 'years' || view === 'months'
  const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
  const size = (layout.tile * dpr) > 320 ? 'lg' : 'sm'

  const ensureVisible = (index: number) => {
    const el = box.current
    const row = rowOf(layout.rows, index)
    if (!el || !row) return
    // Clear of the glass bars, not just the edge of the scroll area.
    if (row.top < el.scrollTop + insetTop) el.scrollTop = row.top - insetTop - 8
    else if (row.top + row.height > el.scrollTop + el.clientHeight - insetBottom) el.scrollTop = row.top + row.height - el.clientHeight + insetBottom + 8
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    const n = items.length
    if (!n) return
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      props.onStartSelecting()
      props.onSelectAll()
      return
    }
    if (e.key === 'Escape') {
      props.onClear()
      return
    }
    const cur = focus.current ?? lastSelected(items, selected) ?? n - 1
    if (e.key === ' ' && props.selecting && !overview) {
      e.preventDefault()
      props.onSelect(cur, 'toggle')
      return
    }
    if ((e.key === 'Enter' || e.key === ' ') && !overview) {
      e.preventDefault()
      props.onOpen(cur)
      return
    }
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -layout.perRow, ArrowDown: layout.perRow }
    const d = step[e.key]
    if (d === undefined || overview) return
    e.preventDefault()
    const next = Math.max(0, Math.min(n - 1, cur + d))
    // Arrows move the focus ring. They only select with Shift, in selection mode.
    moveFocus(next)
    if (props.selecting && e.shiftKey) props.onSelect(next, 'range-add')
    ensureVisible(next)
  }

  // Drag across the tiles to select them, as in Explorer. It adds to what is
  // already selected, and scrolls the grid near its top and bottom edges.
  const inner = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x0: number; y0: number; clientX: number; clientY: number; base: Set<string>; moved: boolean } | null>(null)
  const dragFrame = useRef(0)
  const justDragged = useRef(false)
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  useEffect(() => () => cancelAnimationFrame(dragFrame.current), [])

  const contentPoint = (clientX: number, clientY: number) => {
    const r = inner.current!.getBoundingClientRect()
    return { x: clientX - r.left, y: clientY - r.top }
  }

  const sweep = () => {
    const d = drag.current
    const el = box.current
    if (!d || !el || !inner.current) return
    // Near an edge, scroll, and keep going while the pointer stays there.
    const r = el.getBoundingClientRect()
    const topEdge = r.top + insetTop + EDGE
    const bottomEdge = r.bottom - insetBottom - EDGE
    const speed = d.clientY < topEdge ? -Math.min(40, (topEdge - d.clientY) / 2 + 4) : d.clientY > bottomEdge ? Math.min(40, (d.clientY - bottomEdge) / 2 + 4) : 0
    if (speed) el.scrollTop += speed
    const p = contentPoint(d.clientX, d.clientY)
    const box2 = { left: Math.min(d.x0, p.x), right: Math.max(d.x0, p.x), top: Math.min(d.y0, p.y), bottom: Math.max(d.y0, p.y) }
    setMarquee({ left: box2.left, top: box2.top, width: box2.right - box2.left, height: box2.bottom - box2.top })
    const next = new Set(d.base)
    for (const i of tilesInBox(layout, box2)) {
      const key = items[i]?.key
      if (key) next.add(key)
    }
    props.onSelectKeys(next)
    dragFrame.current = speed ? requestAnimationFrame(sweep) : 0
  }

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || overview || !inner.current || !box.current) return
    const target = e.target as HTMLElement
    if (target.closest('button, .timeline')) return
    // The scroll bar is not content.
    const r = box.current.getBoundingClientRect()
    if (e.clientX - r.left >= box.current.clientWidth) return
    const p = contentPoint(e.clientX, e.clientY)
    drag.current = { id: e.pointerId, x0: p.x, y0: p.y, clientX: e.clientX, clientY: e.clientY, base: selected, moved: false }
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    d.clientX = e.clientX
    d.clientY = e.clientY
    if (!d.moved) {
      const p = contentPoint(e.clientX, e.clientY)
      if (Math.hypot(p.x - d.x0, p.y - d.y0) < DRAG_START) return
      d.moved = true
      // Keeps the moves coming when the pointer leaves the grid. A pointer it can't capture still drags.
      try { box.current?.setPointerCapture(e.pointerId) } catch { /* not capturable */ }
      box.current?.focus()
      if (!props.selecting) props.onStartSelecting()
    }
    if (!dragFrame.current) dragFrame.current = requestAnimationFrame(sweep)
  }

  const endDrag = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    drag.current = null
    cancelAnimationFrame(dragFrame.current)
    dragFrame.current = 0
    setMarquee(null)
    if (box.current?.hasPointerCapture(e.pointerId)) box.current.releasePointerCapture(e.pointerId)
    if (d.moved) {
      // The click that ends a drag is not a click on a photo.
      justDragged.current = true
      setTimeout(() => { justDragged.current = false }, 0)
    }
  }

  const click = (index: number, e: React.MouseEvent) => {
    if (justDragged.current) return
    box.current?.focus()
    if (overview) return props.onDrill(index)
    moveFocus(index)
    const ctrl = e.ctrlKey || e.metaKey
    if (props.selecting || ctrl || e.shiftKey) {
      if (!props.selecting) props.onStartSelecting()
      props.onSelect(index, e.shiftKey ? 'range-add' : 'toggle')
      return
    }
    props.onOpen(index)
  }

  const menu = (index: number, e: React.MouseEvent) => {
    if (!props.onContextMenu || overview) return
    e.preventDefault()
    moveFocus(index)
    props.onContextMenu(index, e)
  }

  // Tiles get handlers that never change, which call the latest ones. A new
  // function each render defeated Tile's memo: every scroll frame and every
  // progress update from a save re-rendered every tile on screen.
  const handlers = useRef({ click, menu })
  handlers.current = { click, menu }
  const onTileClick = useCallback((index: number, e: React.MouseEvent) => handlers.current.click(index, e), [])
  const onTileMenu = useCallback((index: number, e: React.MouseEvent) => handlers.current.menu(index, e), [])

  return (
    <div className="grid-wrap">
    <div className={`grid ${timeline ? 'with-timeline' : ''}`} ref={box} onScroll={onScroll} tabIndex={0} onKeyDown={onKeyDown} aria-label="Photos" role="grid" aria-rowcount={layout.rows.length} aria-multiselectable={props.selecting || undefined}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}>
      <div className="grid-inner" ref={inner} style={{ height: layout.height }}>
        {rows.map((r) =>
          r.kind === 'header' ? (
            <div key={`h${r.start}`} className={`grid-header ${view}`} role="row" style={{ top: r.top, height: r.height }}>
              <span className="grid-title" role="rowheader">{r.label}</span>
              <span className="grid-sub">{r.sub}</span>
              <button
                className="link"
                onClick={() => {
                  if (!props.selecting) props.onStartSelecting()
                  props.onSelectRange(r.start, r.end)
                }}
              >
                {allSelected(items, selected, r.start, r.end) ? 'Deselect' : 'Select'}
              </button>
            </div>
          ) : (
            <div key={`r${r.start}`} className="grid-row" role="row" style={{ top: r.top, height: r.height }}>
              {items.slice(r.start, r.end).map((it, j) => (
                <Tile
                  key={it.key}
                  source={props.source}
                  item={it}
                  index={r.start + j}
                  size={layout.tile}
                  left={SIDE + j * (layout.tile + layout.gap)}
                  thumb={size}
                  selected={selected.has(it.key)}
                  selecting={props.selecting && !overview}
                  focused={focusIndex === r.start + j}
                  badges={!overview}
                  onClick={onTileClick}
                  onMenu={onTileMenu}
                />
              ))}
            </div>
          ),
        )}
        {marquee && <div className="marquee" style={marquee} aria-hidden="true" />}
      </div>
    </div>
    {timeline && (
      <Timeline
        marks={marks}
        contentHeight={layout.height}
        viewport={viewport}
        insetTop={insetTop}
        insetBottom={insetBottom}
        onScrollTo={(y) => {
          const el = box.current
          if (el) el.scrollTop = Math.max(0, y - insetTop - 8)
        }}
      />
    )}
    </div>
  )
}

/**
 * Background indexing holds off while the person scrolls (see `yieldTo` in
 * src/jobs/queue.ts): with it running, scrolling dropped frames; without, none.
 * Told at most every 300 ms; the app holds off 700 ms after the last word.
 */
let lastActive = 0
function markScrolling() {
  const now = performance.now()
  if (now - lastActive < 300) return
  lastActive = now
  void window.photos?.userActive?.().catch(() => {})
}

const MONTH = new Intl.DateTimeFormat(undefined, { month: 'long', timeZone: 'UTC' })
const monthName = (m: MonthMark) => `${MONTH.format(new Date(Date.UTC(2000, m.month, 1)))} ${m.year}`

/**
 * Years and months down the side, as tall as the whole library: a label where
 * each year starts, a dot for each month, a bar for where the view is. Click
 * or drag to jump; hovering says which month is there.
 */
function Timeline({ marks, contentHeight, viewport, insetTop, insetBottom, onScrollTo }: {
  marks: MonthMark[]
  contentHeight: number
  viewport: { top: number; height: number }
  insetTop: number
  insetBottom: number
  onScrollTo: (contentY: number) => void
}) {
  const rail = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(0)
  const [hover, setHover] = useState<{ y: number; mark: MonthMark | null } | null>(null)
  const dragging = useRef(false)
  useLayoutEffect(() => {
    const el = rail.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeight(el.clientHeight))
    ro.observe(el)
    setHeight(el.clientHeight)
    return () => ro.disconnect()
  }, [])
  const plan = useMemo(() => planTimeline(marks, contentHeight, height), [marks, contentHeight, height])
  const railY = (contentY: number) => (contentHeight > 0 ? Math.max(0, Math.min(height, (contentY / contentHeight) * height)) : 0)
  const point = (clientY: number) => {
    const r = rail.current!.getBoundingClientRect()
    const y = Math.max(0, Math.min(height, clientY - r.top))
    return { y, contentY: height ? (y / height) * contentHeight : 0 }
  }
  const jump = (clientY: number) => {
    const { y, contentY } = point(clientY)
    const m = markAt(marks, contentY)
    // Land on the start of the month pointed at, not part-way into it.
    onScrollTo(m && contentY - m.top < (contentHeight / Math.max(1, height)) * 12 ? m.top : contentY)
    setHover({ y, mark: m })
  }
  // Where the view is: the middle of what is on screen.
  const here = railY(viewport.top + viewport.height / 2)
  const span = Math.max(3, (viewport.height / Math.max(1, contentHeight)) * height)

  return (
    <div
      className="timeline"
      ref={rail}
      style={{ top: insetTop + 6, bottom: insetBottom + 6 }}
      aria-hidden="true"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
        jump(e.clientY)
      }}
      onPointerMove={(e) => {
        if (dragging.current) jump(e.clientY)
        else {
          const { y, contentY } = point(e.clientY)
          setHover({ y, mark: markAt(marks, contentY) })
        }
      }}
      onPointerUp={() => { dragging.current = false }}
      onPointerCancel={() => { dragging.current = false }}
      onPointerLeave={() => { if (!dragging.current) setHover(null) }}
    >
      <span className="timeline-view" style={{ top: here - span / 2, height: span }} />
      {plan.dots.map((d) => <span key={`d${d.index}`} className="timeline-dot" style={{ top: d.y }} />)}
      {plan.years.map((l) => <span key={`y${l.index}`} className="timeline-year" style={{ top: l.y }}>{l.year}</span>)}
      <span className="timeline-here" style={{ top: here }} />
      {hover?.mark && <span className="timeline-tip" style={{ top: hover.y }}>{monthName(hover.mark)}</span>}
    </div>
  )
}

function allSelected(items: GalleryItem[], selected: Set<string>, start: number, end: number): boolean {
  if (selected.size < end - start) return false
  for (let i = start; i < end; i++) if (!selected.has(items[i]!.key)) return false
  return true
}

function lastSelected(items: GalleryItem[], selected: Set<string>): number | null {
  if (!selected.size) return null
  for (let i = items.length - 1; i >= 0; i--) if (selected.has(items[i]!.key)) return i
  return null
}

interface TileProps {
  source: SourceId
  item: GalleryItem
  index: number
  size: number
  left: number
  thumb: 'sm' | 'lg'
  selected: boolean
  selecting: boolean
  focused: boolean
  badges: boolean
  onClick: (index: number, e: React.MouseEvent) => void
  onMenu: (index: number, e: React.MouseEvent) => void
}

/** Rest the pointer this long on a Live Photo before it plays, so sweeping across the grid doesn't start them all. */
const LIVE_HOVER_MS = 250
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

const KIND_NAMES: Record<GalleryItem['kind'], string> = { photo: 'Photo', video: 'Video', live: 'Live Photo', burst: 'Burst' }

function tileLabel(item: GalleryItem): string {
  const parts = [KIND_NAMES[item.kind] ?? 'Photo', dayLabel(wall(item.t, item.off))]
  if (item.kind === 'video' && item.dur !== null) parts.push(clock(item.dur))
  if (item.fav) parts.push('favourite')
  return parts.join(', ')
}

const Tile = memo(function Tile({ source, item, index, size, left, thumb, selected, selecting, focused, badges, onClick, onMenu }: TileProps) {
  const [failed, setFailed] = useState(false)
  // A Live Photo plays its motion in place while the pointer rests on it,
  // muted, then settles back on the still.
  const [motion, setMotion] = useState<'off' | 'loading' | 'playing'>('off')
  const hoverTimer = useRef(0)
  const live = item.kind === 'live' && !item.cloud && badges && size >= 64
  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])
  const enter = () => {
    if (!live || reducedMotion()) return
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => setMotion('loading'), LIVE_HOVER_MS)
  }
  const leave = () => {
    window.clearTimeout(hoverTimer.current)
    setMotion('off')
  }
  return (
    <div
      className={`tile ${selected ? 'selected' : ''} ${selecting ? 'selecting' : ''} ${focused ? 'focused' : ''}`}
      style={{ left, width: size, height: size }}
      onClick={(e) => onClick(index, e)}
      onContextMenu={(e) => onMenu(index, e)}
      onPointerEnter={enter}
      onPointerLeave={leave}
      role="gridcell"
      // A name for each tile, so a screen reader says more than "cell".
      aria-label={tileLabel(item)}
      data-key={item.key}
      aria-selected={selected}
    >
      {failed ? (
        <div className="tile-missing">{item.kind === 'video' ? <I.Video /> : <I.Grid />}</div>
      ) : (
        <img
          src={`${mediaUrl(source, item.key, thumb)}&r=${item.revision ?? 0}`}
          loading="lazy"
          decoding="async"
          draggable={false}
          alt=""
          onError={() => setFailed(true)}
        />
      )}
      {!failed && item.marks && <TextMarks marks={item.marks} fit="cover" className="tile-marks" />}
      {motion !== 'off' && (
        <video
          className={`tile-motion ${motion === 'playing' ? 'shown' : ''}`}
          src={mediaUrl(source, item.key, 'motion')}
          muted
          autoPlay
          playsInline
          disablePictureInPicture
          onPlaying={() => setMotion('playing')}
          onEnded={() => setMotion('off')}
          onError={() => setMotion('off')}
        />
      )}
      {badges && size >= 64 && (
        <>
          {item.fav && (
            <span className="badge bl">
              <I.Heart size={14} filled />
            </span>
          )}
          {item.kind === 'video' && <span className="badge br text">{item.dur !== null ? clock(item.dur) : ''}</span>}
          {item.kind === 'live' && (
            <span className={`badge tl ${motion === 'playing' ? 'live-playing' : ''}`}>
              <I.Live size={14} />
            </span>
          )}
          {item.kind === 'burst' && (
            <span className="badge tl" aria-label={`Burst, ${item.frames ?? 1} frames`}>
              <I.Stack size={14} />
              {item.frames && <span>{item.frames}</span>}
            </span>
          )}
          {item.cloud && (
            <span className="badge tr">
              <I.Cloud size={14} />
            </span>
          )}
        </>
      )}
      {selected ? (
        <span className="tile-check">
          <I.Check size={12} />
        </span>
      ) : (
        selecting && <span className="tile-check unticked" aria-hidden="true" />
      )}
    </div>
  )
})
