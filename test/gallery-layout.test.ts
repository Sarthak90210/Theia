import { describe, expect, it } from 'vitest'
import type { GalleryItem } from '../src/gallery/types.ts'
import { groups, layoutGrid, rowOf, SIDE, tilesInBox, visibleRows } from '../app/renderer/layout.ts'

const DAY = 86_400_000
const base = Date.UTC(2026, 0, 10, 12) // noon UTC, 10 Jan 2026

function item(i: number, t: number, off: number | null = 0): GalleryItem {
  return { key: `k${i}`, kind: 'photo', t, off, w: 4032, h: 3024, dur: null, fav: false, edited: false, cloud: false, subtype: null }
}

describe('grid layout', () => {
  it('splits All Photos into rows of perRow square tiles', () => {
    const items = Array.from({ length: 23 }, (_, i) => item(i, base + i))
    const l = layoutGrid(items, 'all', 1000, 5)
    expect(l.perRow).toBe(5)
    expect(l.rows).toHaveLength(5)
    expect(l.rows.every((r) => r.kind === 'tiles' && r.height === l.tile)).toBe(true)
    expect(l.rows.at(-1)).toMatchObject({ start: 20, end: 23 })
    // 12 px either side, and the gaps between.
    expect(l.tile * 5 + l.gap * 4).toBeLessThanOrEqual(1000 - 24)
    expect(l.tile * 5 + l.gap * 4).toBeGreaterThan(1000 - 24 - 5)
  })

  it('groups by the local day where the photo was taken, not UTC', () => {
    // 23:30 UTC on the 10th is 05:00 on the 11th in India (+05:30).
    const late = Date.UTC(2026, 0, 10, 23, 30)
    const items = [item(0, base, 19800), item(1, late, 19800), item(2, late + 60_000, 0)]
    const g = groups(items, 'days')
    expect(g.map((x) => x.label)).toEqual(['Saturday, 10 January 2026', 'Sunday, 11 January 2026', 'Saturday, 10 January 2026'])
  })

  it('puts a header before each month and keeps rows inside their group', () => {
    const items = [item(0, base), item(1, base + DAY), item(2, base + 40 * DAY), item(3, base + 41 * DAY)]
    const l = layoutGrid(items, 'months', 1200, 7)
    const kinds = l.rows.map((r) => r.kind)
    expect(kinds).toEqual(['header', 'tiles', 'header', 'tiles'])
    expect(l.rows[1]).toMatchObject({ start: 0, end: 2 })
    expect(l.rows[3]).toMatchObject({ start: 2, end: 4 })
  })

  it('finds the tile row for an item even when a header shares its start', () => {
    const items = Array.from({ length: 30 }, (_, i) => item(i, base + Math.floor(i / 10) * DAY))
    const l = layoutGrid(items, 'days', 800, 4)
    for (let i = 0; i < items.length; i++) {
      const r = rowOf(l.rows, i)
      expect(r?.kind).toBe('tiles')
      expect(i >= r!.start && i < r!.end).toBe(true)
    }
    expect(rowOf(l.rows, 30)).toBeNull()
  })

  it('returns only rows overlapping the viewport', () => {
    const items = Array.from({ length: 1000 }, (_, i) => item(i, base + i))
    const l = layoutGrid(items, 'all', 1000, 10)
    const rows = visibleRows(l.rows, 5000, 5600)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThan(10)
    for (const r of rows) expect(r.top + r.height >= 5000 && r.top < 5600).toBe(true)
  })
})

describe('drag selection box', () => {
  const items = Array.from({ length: 23 }, (_, i) => item(i, base + i))
  const l = layoutGrid(items, 'all', 1000, 5)
  const step = l.tile + l.gap
  const rows = l.rows.filter((r) => r.kind === 'tiles')

  it('takes every tile the box touches, across rows', () => {
    // From the middle of row 0, column 1, to the middle of row 2, column 3.
    const box = { left: SIDE + step + l.tile / 2, top: rows[0]!.top + l.tile / 2, right: SIDE + 3 * step + l.tile / 2, bottom: rows[2]!.top + l.tile / 2 }
    expect(tilesInBox(l, box)).toEqual([1, 2, 3, 6, 7, 8, 11, 12, 13])
  })

  it('takes nothing for a box in the gap between tiles', () => {
    const left = SIDE + l.tile + 1
    expect(tilesInBox(l, { left, right: left + l.gap - 2, top: rows[0]!.top, bottom: rows[0]!.top + 10 })).toEqual([])
  })

  it('stops at the last tile of a short row', () => {
    const last = rows.at(-1)!
    expect(tilesInBox(l, { left: 0, right: 1000, top: last.top + 1, bottom: last.top + 2 })).toEqual([20, 21, 22])
  })

  it('skips day headers between groups', () => {
    const days = [item(0, base), item(1, base + 1), item(2, base + DAY), item(3, base + DAY + 1)]
    const g = layoutGrid(days, 'days', 1000, 5)
    expect(tilesInBox(g, { left: 0, right: 1000, top: 0, bottom: g.height })).toEqual([0, 1, 2, 3])
  })
})
