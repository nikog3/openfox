/**
 * setInterval that skips ticks while the tab is hidden and runs the callback
 * immediately on restore, so background polling costs no CPU/network and
 * relative labels never show stale values after a tab switch. Returns a
 * cleanup function for useEffect.
 */
export function setIntervalWhenVisible(fn: () => void, ms: number): () => void {
  const timer = setInterval(() => {
    if (document.hidden) return
    fn()
  }, ms)
  const onVisibilityChange = () => {
    if (!document.hidden) fn()
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  return () => {
    clearInterval(timer)
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
}
