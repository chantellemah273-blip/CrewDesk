const DEFAULT_POSIX_ROOTS = ['home', 'Users', 'tmp', 'var', 'opt', 'srv'] as const

export function localFilePathSource(extensionsPattern: string, posixRoots: readonly string[] = DEFAULT_POSIX_ROOTS): string {
  const roots = posixRoots.map((root) => root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const posix = roots ? `|/(?:${roots})/` : ''
  return String.raw`(?<![A-Za-z0-9_:/.-])(?:[A-Za-z]:(?:\\|/(?!/))${posix})[^\x60"'<>|*?\n\r]+?\.(?:${extensionsPattern})(?![\w./\\])`
}

const URL_START = '[a-z][a-z0-9+.-]*://'
// Stop at the closing delimiter of a Markdown destination. Bare URLs can contain parentheses.
const MARKDOWN_DESTINATION = String.raw`(?<=\]\()${URL_START}(?:[^\s<>\x60"'()]|\([^\s<>\x60"'()]*\))+(?=\))`
const URL_SUBSTRING = new RegExp(String.raw`${MARKDOWN_DESTINATION}|${URL_START}[^\s<>\x60"']+`, 'gi')
const PREVIEW_PATH = new RegExp(localFilePathSource('html?|png|jpe?g|gif|webp|svg|pdf'), 'gi')

export function stripUrlSubstrings(text: string): string {
  // Keep offsets for RichText and prevent path matches from spanning a removed URL.
  return text.replace(URL_SUBSTRING, (url) => '\n'.padEnd(url.length))
}

/** Legacy path detection for messages saved before attachments existed. */
export function producedFiles(text: string): string[] {
  const files = new Set<string>()
  for (const [file] of stripUrlSubstrings(text).matchAll(PREVIEW_PATH)) {
    files.add(file)
    if (files.size === 4) break
  }
  return [...files]
}
