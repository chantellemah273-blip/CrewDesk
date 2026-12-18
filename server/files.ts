import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { localFilePathSource, stripUrlSubstrings } from '../shared/file-paths.js'
import type { Attachment } from '../shared/types.js'

const MIME: Record<string, string> = {
  html: 'text/html', htm: 'text/html', md: 'text/markdown', txt: 'text/plain', json: 'application/json', csv: 'text/csv', yml: 'text/yaml', yaml: 'text/yaml', toml: 'text/plain', xml: 'application/xml',
  ts: 'text/typescript', tsx: 'text/typescript', js: 'text/javascript', jsx: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', css: 'text/css', py: 'text/x-python', sh: 'text/x-shellscript', ps1: 'text/plain', sql: 'text/x-sql', go: 'text/x-go', rs: 'text/x-rust', java: 'text/x-java', php: 'text/x-php', rb: 'text/x-ruby',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint', zip: 'application/zip',
}

const EXT = Object.keys(MIME).join('|')
const SAFE_OPEN_EXTENSIONS = new Set([
  '.html', '.htm', '.md', '.txt', '.json', '.csv', '.yml', '.yaml', '.toml', '.xml', '.css', '.sql',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico',
  '.mp4', '.webm', '.mov', '.mp3', '.wav', '.ogg', '.m4a',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip',
])
/** Absolute Windows or POSIX paths ending in a known extension; spaces allowed inside. */
const PATH_RE = new RegExp(localFilePathSource(EXT, ['home', 'Users', 'tmp', 'var', 'opt', 'srv', 'mnt', 'workspace']), 'gi')

export function mimeOf(file: string): string {
  const ext = path.extname(file).slice(1).toLowerCase()
  return MIME[ext] ?? 'application/octet-stream'
}

export function isSafeOpenFile(file: string): boolean {
  return SAFE_OPEN_EXTENSIONS.has(path.extname(file).toLowerCase())
}

/**
 * Files an employee shared in a message: every absolute path in the text or in the tool
 * activity ("Write <path>") that exists and is allowed. Order of first appearance, max 8.
 */
export function collectAttachments(text: string, activity: string[], allowed: (p: string) => boolean): Attachment[] {
  const candidates: string[] = []
  const push = (p: string): void => {
    const clean = p.trim().replace(/[.,;:!?)\]]+$/, '')
    if (clean && !candidates.some((c) => c.toLowerCase() === clean.toLowerCase())) candidates.push(clean)
  }
  for (const line of activity) {
    const m = /^(?:Write|Edit)\s+(.+)$/.exec(line)
    if (m?.[1]) push(m[1])
  }
  for (const [file] of stripUrlSubstrings(text).matchAll(PATH_RE)) push(file)
  const out: Attachment[] = []
  for (const p of candidates) {
    if (out.length >= 8) break
    if (!allowed(p) || !existsSync(p)) continue
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    out.push({ name: path.basename(p), path: p, mime: mimeOf(p), size: st.size })
  }
  return out
}

export function purgeConversationUploads(uploadsDir: string, conversationIds: ReadonlySet<string>,
  removed: readonly Attachment[], retained: readonly Attachment[]): void {
  const folders = [...conversationIds].filter((id) => /^[a-z0-9_-]{1,100}$/i.test(id))
  purgeUploads(uploadsDir, retained, folders, removed, Infinity)
}

export function purgeOrphanUploads(uploadsDir: string, retained: readonly Attachment[], graceMs = 10 * 60_000): void {
  purgeUploads(uploadsDir, retained, [''], [], Date.now() - graceMs)
}

function purgeUploads(uploadsDir: string, retained: readonly Attachment[], folders: string[],
  removed: readonly Attachment[], cutoff: number): void {
  const root = realpathSync(uploadsDir)
  const inside = (dir: string, file: string) => {
    const relative = path.relative(dir, file)
    return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  }
  const key = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file
  const keep = new Set(retained.flatMap(({ path: file }) => existsSync(file) ? [key(realpathSync(file))] : []))
  const sweep = (entry: string): void => {
    const stat = lstatSync(entry, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink()) return
    const real = realpathSync(entry)
    if (entry !== root && !inside(root, real)) return
    if (stat.isDirectory()) {
      for (const name of readdirSync(entry)) sweep(path.join(entry, name))
      if (entry !== root && !readdirSync(entry).length) rmdirSync(entry)
    } else if (stat.isFile() && stat.mtimeMs <= cutoff && !keep.has(key(real))) {
      unlinkSync(entry)
    }
  }

  for (const folder of folders) sweep(path.join(root, folder))
  for (const { path: file } of removed) {
    if (!path.isAbsolute(file) || !(inside(uploadsDir, file) || inside(root, file)) ||
        !lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue
    const real = realpathSync(file)
    if (!inside(root, real)) continue
    sweep(real)
    for (let dir = path.dirname(real); dir !== root && !readdirSync(dir).length; dir = path.dirname(dir)) rmdirSync(dir)
  }
}
