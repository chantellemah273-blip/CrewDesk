/** The studio uses HashRouter. Do not guess another public service on the office's domain. */
export function canvasUrl(id: string, studioUrl?: string, hostname = location.hostname): string | undefined {
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(hostname)
  const base = studioUrl || (local ? 'http://127.0.0.1:3310' : undefined)
  if (!base || !id) return
  try {
    const url = new URL(base)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return
    return url.href.replace(/\/+$/, '') + '/#/canvas/' + encodeURIComponent(id)
  } catch { return }
}
