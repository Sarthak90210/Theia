import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import { recordRequest, startStallRecorder, StepTimer } from '../app/main/stall-recorder.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theia-stalls-'))
const log = path.join(dir, 'stalls.log')
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

async function logged(match: RegExp): Promise<string> {
  for (let i = 0; i < 60; i++) {
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
    if (match.test(text)) return text
    await new Promise((r) => setTimeout(r, 50))
  }
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
}

describe('the stall recorder', () => {
  startStallRecorder(dir)

  it('keeps fs working as before, including what hangs off its functions', () => {
    expect(typeof fs.realpathSync.native).toBe('function')
    expect(fs.realpathSync.native(dir)).toBe(fs.realpathSync(dir))
    expect(fs.existsSync(dir)).toBe(true)
  })

  it('writes down a blocked process with the slow query that blocked it, and where it was called', async () => {
    const db = new Database(':memory:')
    // Long enough to miss several heartbeats.
    const row = db.prepare('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000000) SELECT count(*) AS c FROM n').get() as { c: number }
    expect(row.c).toBe(4_000_000)
    db.close()
    const text = await logged(/blocked \d+ ms[\s\S]*WITH RECURSIVE/)
    expect(text).toMatch(/blocked \d+ ms/)
    expect(text).toMatch(/ms {2}sqlite get WITH RECURSIVE/)
    expect(text).toMatch(/stall-recorder\.test\.ts/)
  })

  it('writes down where a long piece of work spent its time, step by step', async () => {
    const steps = new StepTimer()
    await new Promise((r) => setTimeout(r, 120))
    steps.lap('reading the phone library')
    steps.add('Windows phone listing', 6200)
    steps.write('save of 1 item with iPhone clean-up', 100)
    const text = await logged(/save of 1 item with iPhone clean-up took/)
    expect(text).toMatch(/took \d+ ms: reading the phone library \d+ ms · Windows phone listing 6\.2 s/)
  })

  it('stays quiet about quick work', async () => {
    const steps = new StepTimer()
    steps.lap('quick')
    steps.write('quick save', 5000)
    await new Promise((r) => setTimeout(r, 200))
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').not.toMatch(/quick save/)
  })

  it('writes down a slow window request by name', async () => {
    await recordRequest('items', () => new Promise((r) => setTimeout(r, 1600)))
    expect(await logged(/slow request items: \d+ ms/)).toMatch(/slow request items: \d+ ms/)
  })
})
