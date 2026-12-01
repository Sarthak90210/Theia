import type { GalleryItem } from '../shared/api.ts'
import { dayKey, dayLabel, monthKey, monthLabel, plural, wall } from './format.ts'

/**
 * Where every row of the grid goes, worked out from the item list alone.
 *
 * The grid draws only the rows near the viewport, so it needs every row's
 * position before any image loads. Tiles are square, so a row's height is
 * known from the width. Pure, so it is tested without a window.
 */

export type View = 'years' | 'months' | 'days' | 'all'

export interface HeaderRow {
  kind: 'header'
  top: number
  height: number
  label: string
  sub: string
  /** Item range the header covers, for "select this day". */
  start: number
  end: number
}

export interface TileRow {
  kind: 'tiles'
  top: number
  height: number
  /** Item indices [start, end). */
  start: number
  end: number
}

export type Row = HeaderRow | TileRow

export interface Layout {
  rows: Row[]
  height: number
  tile: number
  perRow: number
  gap: number
}

export const HEADER_HEIGHT = 64
export const PAD = 24
/** Space either side of the tiles: the same on both sides, and tight to the panel's edge. */
export const SIDE = 12

/** Tiles per row for a view, from the zoom slider's value. */
export function perRowFor(view: View, zoom: number): number {
  if (view === 'years') return Math.min(28, zoom * 2 + 4)
  if (view === 'months') return Math.min(20, zoom + 4)
  return zoom
}

/**
 * `inset`: room left above the first row and below the last, for glass bars
 * that float over the grid (the photos scroll on underneath them).
 */
export function layoutGrid(items: GalleryItem[], view: View, width: number, zoom: number, inset = { top: 0, bottom: 0 }): Layout {
  const perRow = Math.max(1, perRowFor(view, zoom))
  const gap = view === 'years' ? 2 : 6
  const inner = Math.max(0, width - SIDE * 2)
  const tile = Math.max(1, Math.floor((inner - gap * (perRow - 1)) / perRow))
  const rows: Row[] = []
  let top = (view === 'all' ? PAD : 0) + inset.top

  const pushTiles = (start: number, end: number) => {
    for (let i = start; i < end; i += perRow) {
      rows.push({ kind: 'tiles', top, height: tile, start: i, end: Math.min(end, i + perRow) })
      top += tile + gap
    }
  }

  if (view === 'all') {
    pushTiles(0, items.length)
  } else {
    for (const g of groups(items, view)) {
      rows.push({ kind: 'header', top, height: HEADER_HEIGHT, label: g.label, sub: plural(g.end - g.start, 'item'), start: g.start, end: g.end })
      top += HEADER_HEIGHT
      pushTiles(g.start, g.end)
      top += 8
    }
  }
  return { rows, height: top + PAD + inset.bottom, tile, perRow, gap }
}

interface Group {
  label: string
  start: number
  end: number
}

/** Runs of items on the same local day, month or year. Items arrive in order. */
export function groups(items: GalleryItem[], view: Exclude<View, 'all'>): Group[] {
  const out: Group[] = []
  let key = ''
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    const d = wall(it.t, it.off)
    const k = view === 'years' ? String(d.getUTCFullYear()) : view === 'months' ? monthKey(d) : dayKey(d)
    if (k !== key || !out.length) {
      key = k
      const label = view === 'years' ? String(d.getUTCFullYear()) : view === 'months' ? monthLabel(d) : dayLabel(d)
      out.push({ label, start: i, end: i + 1 })
    } else {
      out[out.length - 1]!.end = i + 1
    }
  }
  return out
}

/**
 * Indices of the tiles a dragged selection box touches. The box is in the
 * grid's content coordinates (scrolled content, not the window), so it keeps
 * working while the grid scrolls under the pointer.
 */
export function tilesInBox(layout: Layout, box: { left: number; top: number; right: number; bottom: number }): number[] {
  const out: number[] = []
  const step = layout.tile + layout.gap
  for (const row of visibleRows(layout.rows, box.top, box.bottom)) {
    if (row.kind !== 'tiles' || row.top > box.bottom || row.top + row.height < box.top) continue
    for (let i = row.start; i < row.end; i++) {
      const left = SIDE + (i - row.start) * step
      if (left <= box.right && left + layout.tile >= box.left) out.push(i)
    }
  }
  return out
}

/** The rows that overlap [from, to), found by binary search. */
export function visibleRows(rows: Row[], from: number, to: number): Row[] {
  let lo = 0
  let hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    const r = rows[mid]!
    if (r.top + r.height < from) lo = mid + 1
    else hi = mid
  }
  const out: Row[] = []
  for (let i = lo; i < rows.length && rows[i]!.top < to; i++) out.push(rows[i]!)
  return out
}

/** The tile row holding an item, for scrolling it into view. */
export function rowOf(rows: Row[], index: number): TileRow | null {
  // Last row starting at or before the index. A header starts where its first
  // tile row starts and comes before it, so this always lands on tiles.
  let lo = 0
  let hi = rows.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (rows[mid]!.start <= index) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  const r = found >= 0 ? rows[found]! : null
  return r && r.kind === 'tiles' && index < r.end ? r : null
}

/* --------------------------------------------------------------- timeline */

/** Where each month starts in the grid: the top of the row holding its first item. */
export interface MonthMark {
  top: number
  year: number
  /** 0 to 11. */
  month: number
  /** Index of the month's first item. */
  index: number
}

/** Month starts, oldest first, from items in capture order. */
export function monthMarks(items: GalleryItem[], rows: Row[]): MonthMark[] {
  const out: MonthMark[] = []
  let last = ''
  for (let i = 0; i < items.length; i++) {
    const d = wall(items[i]!.t, items[i]!.off)
    const k = `${d.getUTCFullYear()}-${d.getUTCMonth()}`
    if (k === last) continue
    last = k
    const row = rowOf(rows, i)
    if (row) out.push({ top: row.top, year: d.getUTCFullYear(), month: d.getUTCMonth(), index: i })
  }
  return out
}

export interface TimelinePlan {
  /** Year labels that fit, at their place on the rail. */
  years: { y: number; year: number; index: number }[]
  /** One dot per other month, where there is room. */
  dots: { y: number; index: number }[]
}

/**
 * The rail beside the grid: the whole scroll height drawn in `rail` pixels.
 * Each year is labelled where it starts, unless that would crowd the label
 * above it; the newest year is always labelled, as that is where the grid
 * opens. Months between get dots, skipped where they would touch.
 */
export function planTimeline(marks: MonthMark[], contentHeight: number, rail: number, opts = { labelGap: 20, dotGap: 6 }): TimelinePlan {
  const y = (top: number) => (contentHeight > 0 ? Math.max(0, Math.min(rail, (top / contentHeight) * rail)) : 0)
  const starts = marks.filter((m, i) => i === 0 || marks[i - 1]!.year !== m.year)
  const years: TimelinePlan['years'] = []
  for (const m of starts) {
    const at = y(m.top)
    if (years.length && at - years[years.length - 1]!.y < opts.labelGap) continue
    years.push({ y: at, year: m.year, index: m.index })
  }
  const newest = starts[starts.length - 1]
  if (newest && years[years.length - 1]?.year !== newest.year) {
    const at = y(newest.top)
    // Make room for it by dropping the labels it would crowd.
    while (years.length && at - years[years.length - 1]!.y < opts.labelGap) years.pop()
    years.push({ y: at, year: newest.year, index: newest.index })
  }
  const dots: TimelinePlan['dots'] = []
  const taken = years.map((l) => l.y)
  for (const m of marks) {
    const at = y(m.top)
    if (taken.some((t) => Math.abs(t - at) < opts.labelGap / 2)) continue
    if (dots.length && at - dots[dots.length - 1]!.y < opts.dotGap) continue
    dots.push({ y: at, index: m.index })
  }
  return { years, dots }
}

/** The month at a point on the rail: the last that starts at or above it. */
export function markAt(marks: MonthMark[], contentY: number): MonthMark | null {
  let found: MonthMark | null = null
  for (const m of marks) {
    if (m.top > contentY) break
    found = m
  }
  return found ?? marks[0] ?? null
}
