import { spawn } from 'node:child_process'
import { lstatSync, opendirSync, statfsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const windows = process.platform === 'win32'
const outputLimit = 16_000

/** User commands need the OS environment, but not the office's provider or gateway credentials. */
export function toolEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const secrets = /^(?:DEEPSEEK_(?:VOICE_)?API_KEY|DASHSCOPE_API_KEY|CREWDESK_(?:TOKEN|UPSTREAM_TOKEN|FRP_TOKEN)|OPENGROKBOT_TOKEN)$/i
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secrets.test(name)))
}

interface CommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

function run(executable: string, args: string[], cwd: string, signal: AbortSignal, timeout: number, env?: NodeJS.ProcessEnv): Promise<CommandResult> {
  signal.throwIfAborted()
  return new Promise((resolve) => {
    const child = spawn(executable, args, { cwd, env: toolEnvironment(env), windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout = (stdout + chunk).slice(0, outputLimit) })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(0, outputLimit) })
    const kill = () => {
      if (!child.pid) return
      if (windows) {
        const cleanup = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
        const fallback = () => { child.kill() }
        cleanup.once('error', fallback)
        cleanup.once('close', (code) => { if (code) fallback() })
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, timeout)
    signal.addEventListener('abort', kill, { once: true })
    child.once('error', (err) => { stderr = `${stderr}${err.message}` })
    child.once('close', (exitCode) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
      resolve({ exitCode, stdout, stderr, timedOut })
    })
  })
}

async function powerShell(script: string, cwd: string, signal: AbortSignal, timeout: number, env = process.env) {
  const command = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n$ErrorActionPreference = 'Stop'\n" +
    script + '\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }'
  const encoded = Buffer.from(command, 'utf16le').toString('base64')
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
  const result = await run('pwsh.exe', args, cwd, signal, timeout, env)
  if (result.exitCode === null && result.stderr.includes('ENOENT')) return run('powershell.exe', args, cwd, signal, timeout, env)
  return result
}

export function runShell(command: string, cwd: string, signal: AbortSignal, timeout: number): Promise<CommandResult> {
  return windows ? powerShell(command, cwd, signal, timeout) : run('/bin/sh', ['-c', command], cwd, signal, timeout)
}

export function listDirectory(root: string, depth: number, limit: number, isProtected = (_file: string) => false, pattern?: RegExp) {
  const entries: { path: string; type: string; size: number; modifiedAt: string }[] = []
  function scan(directory: string, level: number) {
    const handle = opendirSync(directory)
    try {
      while (entries.length < limit) {
        const entry = handle.readSync()
        if (!entry) break
        const file = path.join(directory, entry.name)
        if (isProtected(file)) continue
        const stat = lstatSync(file, { throwIfNoEntry: false })
        if (!stat) continue
        const type = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'directory' : 'file'
        const relative = path.relative(root, file)
        if (!pattern || pattern.test(relative.split(path.sep).join('/'))) {
          entries.push({ path: relative, type, size: stat.size, modifiedAt: stat.mtime.toISOString() })
        }
        if (type === 'directory' && level < depth) scan(file, level + 1)
      }
    } finally {
      handle.closeSync()
    }
  }
  scan(root, 1)
  return { directory: root, entries, truncated: entries.length === limit }
}

export async function openPath(target: string, cwd: string, signal: AbortSignal) {
  if (windows) {
    return powerShell('Start-Process -FilePath $env:OGB_LOCAL_OPEN_TARGET', cwd, signal, 12_000, { ...process.env, OGB_LOCAL_OPEN_TARGET: target })
  }
  return run(process.platform === 'darwin' ? 'open' : 'xdg-open', [target], cwd, signal, 12_000)
}

export async function clipboard(operation: 'read' | 'write', text: string, cwd: string, signal: AbortSignal) {
  if (!windows) throw new Error('Clipboard 需要 Windows 桌面会话')
  if (operation === 'read') return powerShell('Get-Clipboard -Raw', cwd, signal, 10_000)
  if (!text) return powerShell("Set-Clipboard -Value ''", cwd, signal, 10_000)
  if (text.length > 12_000) throw new Error('剪贴板单次写入最多 12000 字')
  const encoded = Buffer.from(text, 'utf8').toString('base64')
  if (encoded.length > 28_000) throw new Error('剪贴板内容超过当前 Windows 进程的传输限制')
  return powerShell('Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:OGB_LOCAL_CLIPBOARD)))',
    cwd, signal, 10_000, { ...process.env, OGB_LOCAL_CLIPBOARD: encoded })
}

export async function systemInfo(cwd: string, signal: AbortSignal) {
  const cpus = os.cpus()
  const [gpu, listeners, volumes] = await Promise.all([
    run('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'], cwd, signal, 5_000),
    windows ? run('netstat.exe', ['-ano', '-p', 'tcp'], cwd, signal, 5_000) : run('ss', ['-ltn'], cwd, signal, 5_000),
    windows ? powerShell('Get-PSDrive -PSProvider FileSystem | Where-Object { $null -ne $_.Free } | Select-Object Name, Root, Free, Used | ConvertTo-Json -Compress', cwd, signal, 8_000) : undefined,
  ])
  let diskVolumes: unknown[] = []
  if (volumes?.exitCode === 0 && volumes.stdout.trim()) {
    try {
      const parsed: unknown = JSON.parse(volumes.stdout)
      diskVolumes = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
    } catch {
      // PowerShell may return incomplete output.
    }
  }
  const disk = statfsSync(cwd)
  const listenLines = listeners.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => /\bLISTEN(?:ING)?\b/.test(line))
  return {
    platform: os.platform(), arch: os.arch(), cpu: { model: cpus[0]?.model, logicalCores: cpus.length },
    memory: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
    disk: { path: cwd, totalBytes: disk.blocks * disk.bsize, availableBytes: disk.bavail * disk.bsize },
    volumes: diskVolumes,
    gpu: gpu.exitCode === 0 ? gpu.stdout.trim().split(/\r?\n/).map((line) => line.trim()) : [],
    listeningPorts: listenLines.slice(0, 100),
  }
}

export function httpUrl(value: string): URL {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('请输入无凭据的 HTTP 或 HTTPS URL')
  const host = url.hostname.toLowerCase()
  if (host === '0.0.0.0' || host === 'metadata.google.internal' || host === 'metadata' ||
      /^169\.254\./.test(host) || /^\[?fe80:/i.test(host)) {
    throw new Error('内网元数据地址不可访问')
  }
  return url
}

export function extractReadableHtml(html: string): string {
  const entities: Record<string, string> = {
    '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'",
  }
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:p|div|li|tr|h[1-6]|br|section|article|blockquote|pre)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39|#x27);/gi, (match) => entities[match.toLowerCase()] ?? match)
    .replace(/[ \t\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 24_000)
}

export async function fetchText(url: URL, signal: AbortSignal, method = 'GET', data?: string, checkUrl = httpUrl) {
  const initialHref = url.href
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  let response: Response
  for (let hop = 0; ; hop++) {
    response = await fetch(url, { method, body: data, signal: deadline, redirect: 'manual',
    headers: { 'user-agent': 'CrewDesk/0.1', ...(data === undefined ? {} : { 'content-type': 'application/json' }) } })
    const location = response.headers.get('location')
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) break
    await response.body?.cancel()
    if (hop >= 4 || !['GET', 'HEAD'].includes(method)) throw new Error('HTTP 请求重定向超出允许范围')
    url = checkUrl(new URL(location, url).href)
  }
  const contentType = response.headers.get('content-type')
  if (typeof contentType === 'string' && /^(?:image|video|audio|font)\/|application\/(?:octet-stream|zip|pdf|gzip)/i.test(contentType)) {
    await response.body?.cancel()
    throw new Error(`不支持读取二进制响应体 (${contentType.split(';')[0]})`)
  }
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > 10_000_000) {
    await response.body?.cancel()
    throw new Error('响应体超过 10MB 限制')
  }
  const html = typeof contentType === 'string' && /\btext\/html\b/i.test(contentType)
  const readCap = html ? 150_000 : 24_000
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  try {
    while (reader && text.length < readCap) {
      const chunk = await reader.read()
      if (chunk.done) break
      text += chunk.value
    }
  } finally {
    await reader?.cancel().catch(() => undefined)
  }
  const body = html ? extractReadableHtml(text) : text.slice(0, 24_000)
  return {
    status: response.status,
    contentType,
    ...(html || url.href !== initialHref ? { finalUrl: url.href } : {}),
    body,
  }
}
