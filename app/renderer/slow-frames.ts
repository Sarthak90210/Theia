/**
 * Frames the window took too long to draw, sent to the main process for
 * logs\stalls.log. A hang on a slow PC can be in here (scripts, layout,
 * painting) as easily as in the main process, which has its own recorder.
 */
const SLOW_FRAME_MS = 250

interface ScriptTiming { invoker?: string; sourceFunctionName?: string; sourceURL?: string; duration: number }
interface AnimationFrame extends PerformanceEntry { blockingDuration?: number; scripts?: ScriptTiming[] }

function where(url: string | undefined): string {
  if (!url) return ''
  return url.replace(/^.*[\\/]/, '').replace(/\?.*$/, '')
}

export function watchSlowFrames(report: (ms: number, detail: string) => void) {
  const types = PerformanceObserver.supportedEntryTypes ?? []
  const type = types.includes('long-animation-frame') ? 'long-animation-frame' : types.includes('longtask') ? 'longtask' : null
  if (!type) return
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as AnimationFrame[]) {
      // Blocking time, not duration: a window behind others is drawn about
      // once a second, and each of those idle frames lasts a second.
      const blocked = entry.blockingDuration ?? entry.duration
      if (document.hidden || blocked < SLOW_FRAME_MS) continue
      const scripts = (entry.scripts ?? [])
        .filter((s) => s.duration >= 20)
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 4)
        .map((s) => `${Math.round(s.duration)} ms ${s.invoker ?? ''}${s.sourceFunctionName ? ` ${s.sourceFunctionName}` : ''} ${where(s.sourceURL)}`.trim())
      const view = document.querySelector('.side-item.active')?.textContent?.trim() ?? ''
      const detail = [view && `in ${view}`, scripts.length ? scripts.join('; ') : 'no single script: layout, painting or many small scripts']
        .filter(Boolean).join(' · ')
      report(blocked, detail)
    }
  }).observe({ type, buffered: true })
}
