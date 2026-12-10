import { useEffect, useState } from 'react'

/**
 * Shared wall-clock ticker. Every consumer asking for the same (bucketed)
 * period subscribes to ONE interval instead of mounting its own — a running
 * session used to stack 5+ independent 100ms-1s intervals, each re-rendering
 * its component. Periods are bucketed to multiples of BASE_MS, and group
 * timers pause while the tab is hidden (catching up on restore).
 */
const BASE_MS = 100

interface TickerGroup {
  subs: Set<() => void>
  timer: ReturnType<typeof setInterval> | null
}

const groups = new Map<number, TickerGroup>()

let visibilityWired = false

function startGroupTimer(period: number, group: TickerGroup): void {
  if (document.hidden || group.timer !== null) return
  group.timer = setInterval(() => {
    for (const fn of group.subs) fn()
  }, period)
}

function wireVisibility(): void {
  if (visibilityWired) return
  visibilityWired = true
  document.addEventListener('visibilitychange', () => {
    for (const [period, group] of groups) {
      if (document.hidden) {
        if (group.timer !== null) {
          clearInterval(group.timer)
          group.timer = null
        }
      } else {
        startGroupTimer(period, group)
      }
    }
  })
}

export function subscribeTicker(periodMs: number, cb: () => void): () => void {
  const period = Math.max(BASE_MS, Math.ceil(periodMs / BASE_MS) * BASE_MS)
  wireVisibility()
  let group = groups.get(period)
  if (!group) {
    group = { subs: new Set<() => void>(), timer: null }
    groups.set(period, group)
  }
  startGroupTimer(period, group)
  group.subs.add(cb)
  return () => {
    group.subs.delete(cb)
    if (group.subs.size === 0) {
      if (group.timer !== null) clearInterval(group.timer)
      groups.delete(period)
    }
  }
}

/** Returns a `Date.now()` value refreshed on the shared ticker at `periodMs`. */
export function useTicker(periodMs: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => subscribeTicker(periodMs, () => setNow(Date.now())), [periodMs])
  return now
}

/** Test-only: number of live shared ticker groups. */
export function getTickerCountForTest(): number {
  return groups.size
}
