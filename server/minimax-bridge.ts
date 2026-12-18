import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { RENDER_ASPECT_RATIOS, type DirectorInput, type MessageMedia, type RenderTask, type TeamSettings } from '../shared/types.js'

export interface RenderIncident {
  phase: 'setup' | 'dispatch' | 'node' | 'tracking'
  error: string
  code?: string
  model?: string
  unchangedCanvas?: boolean
  canRetry: boolean
}

export type RenderDecision = 'retry' | 'stop' | undefined

export const MINIMAX_DISABLED = '未配置媒体工作台。接入兼容的工作台需设置 MINIMAX_GATEWAY_URL。'
export const MINIMAX_OFFLINE = '媒体工作台连接失败，请检查网关地址与服务状态'
export const MINIMAX_TOOLS = ['generate_image', 'generate_video', 'edit_image', 'upscale'] as const
export const MINIMAX_ASSETS_MAX_LIMIT = 50

type GatewaySettings = Pick<TeamSettings, 'minimaxGatewayUrl'>
type JsonObject = Record<string, unknown>
type MiniMaxTool = (typeof MINIMAX_TOOLS)[number]

export interface MiniMaxActiveJob {
  jobId: string
  modelId?: string
  modelName?: string
  phase?: string
  phaseLabel?: string
  step?: number
  total?: number
  progressPercent?: number
  startedAt?: string
}

export interface MiniMaxCanvasNodeSummary {
  id: string
  ref?: string
  type?: string
  modelId?: string
  stage: RenderTask['stage']
  stageLabel: string
  status?: string
  pipelineState?: string
  assetId?: string
  jobId?: string
  activePhase?: string
  step?: number
  total?: number
  progressPercent?: number
  error?: string
}

export interface MiniMaxCanvasInspection {
  id: string
  title?: string
  revision?: number
  stageSummary: string
  counts: { imageDone: number; imageTotal: number; videoDone: number; videoTotal: number;
    audioDone: number; audioTotal: number; mergeDone: number; mergeTotal: number }
  completedImageAssetIds: string[]
  completedVideoAssetIds: string[]
  nodes: MiniMaxCanvasNodeSummary[]
}

export interface MiniMaxJobInput {
  tool: MiniMaxTool
  prompt: string
  model_id?: string
  aspect_ratio?: string
  quality?: string
  count?: number
  reference_asset_ids?: string[]
  source_asset_id?: string
  /** 网关的 LoRA 选择：id 必须来自工作台注册表（krea-registry），strength 在各自区间内。 */
  loras?: { id: string; strength?: number }[]
}

export interface MiniMaxJobResult {
  jobId: string
  /** Older callers can still open the first job through jobId/statusUrl. */
  jobIds?: string[]
  batchId?: string
  status: string
  statusUrl: string
  media?: MessageMedia[]
  timedOut?: boolean
  error?: string
  progress?: number
  tool?: string
  input?: JsonObject
}

export class MiniMaxError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly directorEnded = false) {
    super(message)
  }
}

export function normalizeGatewayUrl(value: string): string {
  const url = new URL(value.trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('MiniMaxH3 网关地址必须是无凭据的 HTTP 或 HTTPS URL')
  }
  return url.href.replace(/\/+$/, '')
}

export function configuredGateway(settings?: GatewaySettings): string | undefined {
  return process.env.MINIMAX_GATEWAY_URL?.trim() || settings?.minimaxGatewayUrl?.trim() || undefined
}

export function getGatewayUrl(settings?: GatewaySettings): string {
  const url = configuredGateway(settings)
  if (!url) throw new MiniMaxError(MINIMAX_DISABLED, 503)
  return normalizeGatewayUrl(url)
}

function object(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {}
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function shortRead(signal?: AbortSignal): RequestInit {
  const timeout = AbortSignal.timeout(3_000)
  return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
}

function errorMessage(data: JsonObject): string | undefined {
  return string(data.message) ?? string(data.error) ?? string(object(data.error).message)
}

function pathId(id: string): string {
  if (!id.trim() || id === '.' || id === '..' || /[/\\\x00-\x1f]/u.test(id)) throw new MiniMaxError('MiniMaxH3 资产或任务 ID 无效', 400)
  return encodeURIComponent(id)
}

async function gatewayFetch(base: string, route: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(`${base}${route}`, { ...init, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(3_000) })
  } catch (err) {
    if (init.signal?.aborted) throw err
    throw new MiniMaxError(MINIMAX_OFFLINE, 503)
  }
}

async function gatewayJson(base: string, route: string, init?: RequestInit, allowComfyUnavailable = false): Promise<JsonObject> {
  const response = await gatewayFetch(base, route, init)
  const data = object(await response.json().catch(() => undefined))
  if (init?.signal?.aborted) init.signal.throwIfAborted()
  if (allowComfyUnavailable && data.error_code === 'COMFY_UNAVAILABLE') return data
  if (!response.ok || data.ok === false || Object.keys(data).length === 0) {
    const status = data.error_code === 'COMFY_UNAVAILABLE' ? 503 : response.ok ? 502 : response.status
    throw new MiniMaxError(errorMessage(data) ?? `MiniMaxH3 网关返回 HTTP ${response.status}`, status, string(data.error_code) ?? string(data.code))
  }
  return data
}

function summarizeModels(data: JsonObject) {
  const routes = object(data.routes)
  return array(data.catalog).flatMap((entry) => {
    const model = object(entry)
    const id = string(model.model_id) ?? string(model.id)
    const tool = string(model.tool)
    const kind = model.mode === 'video' || tool === 'generate_video' || tool === 'upscale_video' ? 'video' : 'image'
    if (!id || model.hidden === true || !['generate_image', 'generate_video', 'edit_image', 'upscale', 'upscale_image', 'upscale_video'].includes(tool ?? '')) return []
    const route = object(routes[string(model.pipeline_id) ?? tool ?? ''])
    return [{ id, title: string(model.display_name) ?? id, kind, tool, available: model.available === true || (model.available === undefined && route.available === true) }]
  })
}

async function readMiniMaxHealth(settings?: GatewaySettings, signal?: AbortSignal) {
  let gatewayUrl = configuredGateway(settings) ?? ''
  const init = shortRead(signal)
  try {
    gatewayUrl = getGatewayUrl(settings)
    const [models, queue] = await Promise.allSettled([
      gatewayJson(gatewayUrl, '/api/models', init, true),
      gatewayJson(gatewayUrl, '/api/generation-status', init),
    ])
    const data = models.status === 'fulfilled' ? models.value : {}
    const status = queue.status === 'fulfilled' ? queue.value : {}
    const online = models.status === 'fulfilled' || queue.status === 'fulfilled' ||
      [models, queue].some((result) => result.status === 'rejected' && result.reason instanceof MiniMaxError && result.reason.message !== MINIMAX_OFFLINE)
    const comfyAvailable = models.status === 'fulfilled' && data.error_code !== 'COMFY_UNAVAILABLE'
    const available = summarizeModels(data).filter((model) => model.available)
    const busy = status.busy === true || array(status.active).length > 0 || array(status.queued).length > 0 ||
      [status.running, status.pending, status.queue_running, status.queue_pending, status.queued].some((count) => typeof count === 'number' ? count > 0 : array(count).length > 0)
    const error = !online ? MINIMAX_OFFLINE : !comfyAvailable ? errorMessage(data) ?? '无法查询 ComfyUI 可用性' :
      queue.status === 'rejected' ? '无法查询 MiniMaxH3 GPU 队列状态' : undefined
    const health = { online, gatewayUrl, modelCount: available.length, comfyAvailable, busy, ...(error ? { error } : {}) }
    return { health, models: available, activeJobs: parseActiveJobs(status) }
  } catch (err) {
    const health = { online: false, gatewayUrl, modelCount: 0, comfyAvailable: false, busy: false, error: err instanceof Error ? err.message : MINIMAX_OFFLINE }
    return { health, models: [], activeJobs: [] }
  }
}

export async function checkMiniMaxHealth(settings?: GatewaySettings, signal?: AbortSignal) {
  return (await readMiniMaxHealth(settings, signal)).health
}

export async function listMiniMaxModels(settings?: GatewaySettings, signal?: AbortSignal) {
  const data = await gatewayJson(getGatewayUrl(settings), '/api/models', shortRead(signal), true)
  return summarizeModels(data)
}

function mediaOf(raw: unknown, fallback?: { kind: MessageMedia['kind']; jobId: string; model?: string; prompt?: string }): MessageMedia | undefined {
  const item = object(raw)
  const assetId = string(raw) ?? string(item.asset_id) ?? string(item.output_asset_id) ?? string(item.id)
  if (!assetId || item.file_available === false || item.missing === 1 || item.missing === true) return
  const type = string(item.type) ?? string(item.kind) ?? string(item.mime_type) ?? string(item.mime)
  const kind = type === 'video' || type?.startsWith('video/') ? 'video' :
    type === 'image' || type?.startsWith('image/') ? 'image' : type ? undefined : fallback?.kind
  if (!kind) return
  const url = `/api/minimax/assets/${pathId(assetId)}`
  return {
    kind, assetId, url: `${url}/file`, thumbnailUrl: `${url}/thumbnail`,
    title: string(item.title) ?? string(item.name),
    model: string(item.model_id) ?? string(item.model) ?? fallback?.model,
    prompt: string(item.prompt) ?? fallback?.prompt,
    jobId: fallback?.jobId ?? string(item.job_id),
  }
}

export async function listMiniMaxAssets(limit = 20, settings?: GatewaySettings, signal?: AbortSignal): Promise<MessageMedia[]> {
  const count = Number.isFinite(limit) ? Math.max(1, Math.min(MINIMAX_ASSETS_MAX_LIMIT, Math.trunc(limit))) : 20
  const data = await gatewayJson(getGatewayUrl(settings), `/api/assets?limit=${count}`, shortRead(signal))
  return array(data.assets).map((asset) => mediaOf(asset)).filter((asset): asset is MessageMedia => asset !== undefined).slice(0, count)
}

export async function getMiniMaxAsset(assetId: string, settings?: GatewaySettings, signal?: AbortSignal): Promise<MessageMedia | undefined> {
  const route = `/api/assets/${pathId(assetId)}`
  try {
    const data = await gatewayJson(getGatewayUrl(settings), route, shortRead(signal))
    const asset = mediaOf(data.asset ?? data)
    if (asset?.assetId === assetId) return asset
    if (data.asset || data.asset_id || data.id) return undefined
  } catch (error) {
    signal?.throwIfAborted()
    const unsupported = error instanceof MiniMaxError && [404, 405, 501].includes(error.status)
    if (!unsupported && !(error instanceof DOMException && error.name === 'TimeoutError')) throw error
  }
  return (await listMiniMaxAssets(MINIMAX_ASSETS_MAX_LIMIT, settings, signal)).find((asset) => asset.assetId === assetId)
}

export async function fetchMiniMaxAsset(id: string, variant: 'file' | 'thumbnail', settings: GatewaySettings, range?: string, signal?: AbortSignal): Promise<Response> {
  const base = getGatewayUrl(settings)
  const route = `/api/assets/${pathId(id)}`
  const init = { headers: { 'accept-encoding': 'identity', ...(range ? { range } : {}) }, signal }
  const response = await gatewayFetch(base, `${route}/${variant}`, init)
  // AgentGateway serves video previews through /poster.
  if (variant !== 'thumbnail' || response.status !== 404) return response
  await response.body?.cancel()
  return gatewayFetch(base, `${route}/poster`, init)
}

export function parseMiniMaxJobInput(value: unknown): MiniMaxJobInput {
  const body = object(value)
  const input = object(body.input ?? body)
  const tool = MINIMAX_TOOLS.find((item) => item === body.tool)
  const prompt = string(input.prompt)
  if (!tool || !prompt) throw new MiniMaxError(`请提供 prompt 和有效的 tool（${MINIMAX_TOOLS.join('、')}）`, 400)
  const count = input.count ?? 1
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) throw new MiniMaxError('count 必须是正整数', 400)
  const references = input.reference_asset_ids ?? []
  if (!Array.isArray(references) || !references.every((id): id is string => typeof id === 'string' && id.trim().length > 0)) {
    throw new MiniMaxError('reference_asset_ids 必须是资产 ID 字符串数组', 400)
  }
  const source = string(input.source_asset_id) ?? string(input.asset_id) ??
    ((tool === 'edit_image' || tool === 'upscale') && references.length === 1 ? references[0]?.trim() : undefined)
  const sourceId = source && (/^\/(?:api\/minimax\/)?assets\/([a-f\d-]{36})(?:\/file)?$/i.exec(source)?.[1] ?? source)
  const rawLoras = input.loras ?? []
  if (!Array.isArray(rawLoras)) throw new MiniMaxError('loras 必须是数组', 400)
  const loras = rawLoras.map((item) => {
    if (typeof item === 'string') return { id: item.trim() }
    const entry = object(item)
    const id = string(entry.id)
    if (!id) throw new MiniMaxError('loras 的每一项需要 id', 400)
    const strength = entry.strength
    if (strength !== undefined && (typeof strength !== 'number' || !Number.isFinite(strength))) {
      throw new MiniMaxError('loras 的 strength 必须是数字', 400)
    }
    return strength === undefined ? { id } : { id, strength }
  })
  return { tool, prompt, model_id: string(input.model_id), aspect_ratio: string(input.aspect_ratio) ?? '3:4', quality: string(input.quality) ?? 'standard', count, reference_asset_ids: references,
    ...(sourceId ? { source_asset_id: sourceId } : {}),
    ...(loras.length ? { loras } : {}) }
}

const COMPLETE = new Set(['completed', 'succeeded', 'success', 'done', 'finished'])
const FAILED = new Set(['failed', 'error', 'cancelled', 'canceled', 'persistence_error'])
const jobSettled = (job: MiniMaxJobResult) => FAILED.has(job.status) || (COMPLETE.has(job.status) && !!job.media?.length)

type PipelineTool = MiniMaxTool | 'add_video_audio' | 'upscale_video'

async function readJob(base: string, jobId: string, signal: AbortSignal, input?: { tool: PipelineTool; prompt?: string; model_id?: string }): Promise<MiniMaxJobResult> {
  const route = `/api/jobs/${pathId(jobId)}`
  const data = await gatewayJson(base, route, { signal })
  const job = object(data.job ?? data)
  const status = string(job.status) ?? 'queued'
  const jobInput = object(job.input ?? job.request ?? job.request_snapshot)
  const progress = Number(job.progress ?? job.progress_percent)
  const result: MiniMaxJobResult = {
    jobId, status, statusUrl: `/api/minimax/jobs/${pathId(jobId)}`, tool: string(job.tool) ?? input?.tool,
    ...(Number.isFinite(progress) ? { progress: progress > 0 && progress < 1 ? progress * 100 : progress } : {}),
    ...(Object.keys(jobInput).length ? { input: jobInput } : {}),
  }
  if (FAILED.has(status)) return { ...result, error: errorMessage(job) ?? errorMessage(data) ?? `MiniMaxH3 任务状态为 ${status}` }
  if (!COMPLETE.has(status)) return result

  const fallback = {
    kind: ['generate_video', 'add_video_audio', 'upscale_video'].includes(result.tool ?? '') ? 'video' as const : 'image' as const,
    jobId, model: string(job.model_id) ?? string(jobInput.model_id) ?? input?.model_id,
    prompt: string(job.prompt) ?? string(jobInput.prompt) ?? input?.prompt,
  }
  let output: JsonObject = object(job.output)
  try {
    const result = await gatewayJson(base, `${route}/output`, { signal })
    output = object(result.output ?? result)
  } catch (error) {
    if (signal.aborted) throw error
  }
  const media = new Map<string, MessageMedia>()
  for (const candidate of [output.asset, ...array(output.assets), ...array(output.outputs), job.asset, ...array(job.assets), output.output_asset_id ?? output.asset_id, job.output_asset_id ?? job.asset_id, ...array(output.output_asset_ids), ...array(job.output_asset_ids)]) {
    const asset = mediaOf(candidate, fallback)
    if (asset && !media.has(asset.url)) media.set(asset.url, asset)
  }
  return media.size ? { ...result, media: [...media.values()] } : { ...result, error: '任务已完成，网关暂未返回输出资产' }
}

export async function getMiniMaxJob(jobId: string, settings?: GatewaySettings, signal = AbortSignal.timeout(3_000)): Promise<MiniMaxJobResult> {
  return readJob(getGatewayUrl(settings), jobId, signal)
}

interface JobWaitOptions {
  settings?: GatewaySettings
  signal?: AbortSignal
  timeoutMs?: number
  pollIntervalMs?: number
  onPoll?: (job: MiniMaxJobResult) => void
  retryTaskId?: string
  recoverEmptyCanvas?: boolean
  recoveryName?: string
  diagnoseRender?: (incident: RenderIncident, signal: AbortSignal) => Promise<RenderDecision>
}

export function submitAndWaitMiniMaxJob(params: MiniMaxJobInput & JobWaitOptions): Promise<MiniMaxJobResult> {
  const { tool, ...input } = parseMiniMaxJobInput(params)
  if ((tool === 'edit_image' || tool === 'upscale') && !input.source_asset_id) {
    throw new MiniMaxError('缺少本次制作的原图素材 ID', 400, 'SOURCE_ASSET_REQUIRED')
  }
  return submitJob(tool, input, params)
}

async function submitJob(tool: PipelineTool, input: JsonObject, params: JobWaitOptions): Promise<MiniMaxJobResult> {
  const base = getGatewayUrl(params.settings)
  const submitSignal = AbortSignal.any([AbortSignal.timeout(3_000), ...(params.signal ? [params.signal] : [])])
  let accepted: JsonObject
  try {
    accepted = await gatewayJson(base, '/api/jobs', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, scope: 'work', input }), signal: submitSignal,
    })
  } catch (err) {
    if (submitSignal.aborted && !params.signal?.aborted) throw new MiniMaxError('MiniMaxH3 提交请求超时，请先查看工作台队列再决定是否重试', 504)
    throw err
  }
  const jobs = new Map<string, MiniMaxJobResult>()
  for (const item of array(accepted.jobs)) {
    const child = object(item)
    const id = string(child.job_id)
    if (!id) continue
    jobs.set(id, { jobId: id, status: string(child.status) ?? 'queued', statusUrl: `/api/minimax/jobs/${pathId(id)}` })
  }
  const jobId = string(accepted.job_id) ?? jobs.keys().next().value
  if (!jobId) throw new MiniMaxError('MiniMaxH3 网关未返回任务 ID', 502)
  const receipt: MiniMaxJobResult = { jobId, status: string(accepted.status) ?? 'queued', statusUrl: `/api/minimax/jobs/${pathId(jobId)}`,
    ...(jobs.size ? { jobIds: [...jobs.keys()], batchId: string(accepted.batch_id) } : {}) }
  let result = receipt
  const configured = params.timeoutMs ?? Number(process.env.MINIMAX_JOB_TIMEOUT_MS ?? 180_000)
  const waitPerJob = Number.isSafeInteger(configured) && configured >= 0 && configured <= 2_147_483_647 ? configured : 180_000
  const timeoutMs = Math.min(2_147_483_647, waitPerJob * (params.timeoutMs === undefined ? Math.max(1, jobs.size) : 1))
  if (timeoutMs === 0) return result
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout
  const lookup = { tool, prompt: string(input.prompt), model_id: string(input.model_id) }
  try {
    for (;;) {
      await delay(params.pollIntervalMs ?? 2_000, undefined, { signal })
      if (!jobs.size) {
        result = await readJob(base, jobId, signal, lookup)
      } else {
        const pending = [...jobs.values()].filter((job) => !jobSettled(job))
        await Promise.allSettled(pending.map(async (job) => {
          jobs.set(job.jobId, await readJob(base, job.jobId, AbortSignal.any([signal, AbortSignal.timeout(8000)]), lookup))
        }))
        signal.throwIfAborted()
        const latest = [...jobs.values()]
        const finished = latest.every(jobSettled)
        const media = [...new Map(latest.flatMap((job) => job.media ?? []).map((asset) => [asset.url, asset])).values()]
        const failed = latest.filter((job) => FAILED.has(job.status)).length
        const progress = latest.reduce((total, job) => total + (jobSettled(job) ? 100 : job.progress ?? 0), 0) / latest.length
        result = { ...receipt, status: finished ? media.length ? 'completed' : 'failed' : 'running', progress,
          ...(media.length ? { media } : {}),
          ...(finished && failed ? { error: `有 ${failed} 项制作未完成` } : {}) }
      }
      params.onPoll?.(result)
      if (COMPLETE.has(result.status) || FAILED.has(result.status)) return result
    }
  } catch (err) {
    if (timeout.aborted && !params.signal?.aborted) return { ...result, timedOut: true }
    return { ...result, error: params.signal?.aborted ? '已停止等待，任务仍可在工作台查询' : err instanceof Error ? err.message : '查询 MiniMaxH3 任务失败' }
  }
}

export function parseDirectorInput(value: unknown): DirectorInput {
  const body = object(value)
  const task = string(body.task)
  const kind = body.kind
  if (!task || task.length > 9_000 || (kind !== 'image' && kind !== 'video')) throw new MiniMaxError('请选择图片或视频，并提供 1–9000 字的制作要求', 400)
  const aspectRatio = body.aspectRatio ?? (kind === 'video' ? '16:9' : '3:4')
  if (!RENDER_ASPECT_RATIOS.some((ratio) => ratio === aspectRatio)) throw new MiniMaxError('不支持该画面比例', 400)
  const referenceAssetIds = body.referenceAssetIds ?? []
  if (!Array.isArray(referenceAssetIds) || referenceAssetIds.length > 20 ||
      !referenceAssetIds.every((id) => typeof id === 'string' && /^[\w-]{1,128}$/.test(id))) {
    throw new MiniMaxError('参考素材必须是有效的资产 ID，最多 20 个', 400)
  }
  const videoPipeline = body.videoPipeline ?? 'director_full'
  if (videoPipeline !== 'director_full' && videoPipeline !== 'quick') throw new MiniMaxError('不支持该视频管线', 400)
  return { task, kind, aspectRatio: aspectRatio as DirectorInput['aspectRatio'], referenceAssetIds, videoPipeline, projectName: string(body.projectName)?.slice(0, 100), canvasId: string(body.canvasId), premise: string(body.premise)?.slice(0, 3000), audioPrompt: string(body.audioPrompt)?.slice(0, 1200) }
}


type RenderUpdate = (stage: RenderTask['stage'], label: string, samplingProgress?: number, detail?: string) => void
const canvasIdPattern = /^[a-zA-Z0-9_-]{1,64}$/
const postJson = (body: object, signal: AbortSignal): RequestInit =>
  ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })

const terminalJobFailure = (status: unknown) => ['failed', 'error', 'persistence_error'].includes(String(status))
const blockedRender = /api.?key|密钥|未授权|权限|forbidden|unauthorized|MODEL_WEIGHTS_MISSING|权重.{0,8}(缺失|未安装)|LIVE_GENERATION_DISABLED|safety|内容审核|INVALID_CANVAS_DOCUMENT|素材.{0,10}(缺失|不存在)|(?:out of memory|CUDA OOM|显存不足)/iu
const retryReadError = (error: unknown) => error instanceof MiniMaxError && (error.status === 429 || error.status >= 500) ||
  error instanceof DOMException && error.name === 'TimeoutError'

async function checkedRead<T>(read: () => Promise<T>, signal: AbortSignal, onRetry: () => void): Promise<T> {
  for (let attempt = 0;; attempt++) {
    try { return await read() } catch (error) {
      signal.throwIfAborted()
      if (attempt >= 2 || !retryReadError(error)) throw error
      onRetry()
      await delay(attempt === 0 ? 350 : 900, undefined, { signal })
    }
  }
}

async function diagnose(options: JobWaitOptions, incident: RenderIncident, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  const decision = await options.diagnoseRender?.(incident, signal).catch(() => undefined)
  signal.throwIfAborted()
  return incident.canRetry && decision !== 'stop'
}

const creating = new Map<string, Promise<{ id: string; title: string }>>()

export function ensureProjectCanvas(input: { projectName: string; canvasId?: string; premise?: string },
  settings?: GatewaySettings, signal = AbortSignal.timeout(12_000)): Promise<{ id: string; title: string }> {
  const base = getGatewayUrl(settings)
  const title = input.projectName.trim().normalize('NFC').slice(0, 100) || 'CrewDesk'
  if (input.canvasId && !canvasIdPattern.test(input.canvasId)) throw new MiniMaxError('画布 ID 无效', 400)
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'project'
  const id = input.canvasId ?? ('proj-' + slug + '-' + createHash('sha256').update(title).digest('hex').slice(0, 16))
  const key = base + ':' + id
  const pending = creating.get(key)
  if (pending) return pending
  const start = async () => {
    const listed = await gatewayJson(base, '/api/canvases', { signal })
    const canvases = array(listed.canvases).map(object)
    const existing = canvases.find((item) => Boolean(string(item.id) && canvasIdPattern.test(String(item.id))) &&
      (input.canvasId ? item.id === input.canvasId : item.title === title || item.id === id))
    const selectedId = string(existing?.id) ?? id
    const route = '/api/canvases/' + selectedId
    let selectedTitle = string(existing?.title) ?? title
    if (!existing) {
      try {
        await gatewayJson(base, route, { ...postJson({ title, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, revision: 0 }, signal), method: 'PUT' })
      } catch (error) {
        if (!(error instanceof MiniMaxError) || error.status !== 409) throw error
        selectedTitle = string(object((await gatewayJson(base, route, { signal })).canvas).title) ?? title
      }
    }
    const premise = input.premise?.trim().slice(0, 3000) || title
    const currentMemory = object((await gatewayJson(base, route + '/memory', { signal })).memory)
    if (!string(currentMemory.premise)) await gatewayJson(base, route + '/memory', {
      ...postJson({ premise }, signal), method: 'PUT',
    })
    return { id: selectedId, title: selectedTitle }
  }
  const task = start().finally(() => creating.delete(key))
  creating.set(key, task)
  return task
}

function stageFor(node: JsonObject): { stage: RenderTask['stage']; label: string } {
  if (node.modelId === 'video_concat' || node.pipelineKind === 'video_merge') return { stage: 'assembling', label: '整片合成' }
  if (node.modelId === 'nomos2x_video' || node.pipelineKind === 'video_upscale') return { stage: 'upscaling', label: 'Nomos 2× 超分' }
  if (node.type === 'audio' || ['video_audio', 'video_mux', 'speech_tts'].includes(String(node.pipelineKind)) ||
      ['mmaudio_v2a', 'video_audio_mux', 'qwen3_tts'].includes(String(node.modelId))) return { stage: 'adding_audio', label: '拟音合流' }
  if (node.type === 'video') return { stage: 'generating_480p', label: 'Wan2.2 480p' }
  return { stage: 'generating_image', label: '精绘画面' }
}

async function attachCanvasReferences(base: string, route: string, canvas: JsonObject, ids: string[],
  readCanvas: () => Promise<JsonObject>, signal: AbortSignal): Promise<JsonObject> {
  const references = [...new Set(ids)]
  const findMissing = (doc: JsonObject) => {
    const existing = new Set(array(doc.nodes).map((node) => object(node).assetId))
    return references.filter((id) => !existing.has(id))
  }
  const missing = findMissing(canvas)
  if (!missing.length) return canvas
  const kinds = new Map<string, string>()
  for (const id of missing) {
    const asset = object((await gatewayJson(base, '/api/assets/' + pathId(id), { signal })).asset)
    if (asset.asset_id !== id || !['image', 'video', 'audio'].includes(String(asset.type))) {
      throw new MiniMaxError('指定参考素材不存在或类型不受支持。', 400)
    }
    kinds.set(id, String(asset.type))
  }
  for (let attempt = 0;; attempt++) {
    const stillMissing = findMissing(canvas)
    if (!stillMissing.length) return canvas
    if (!Number.isSafeInteger(canvas.revision)) throw new MiniMaxError('画布没有可核对的版本，无法挂载参考素材。', 409)
    const nodes = array(canvas.nodes).map(object)
    const x = Math.min(240, ...nodes.map((node) => typeof node.x === 'number' ? node.x : 240)) - 220
    const added = stillMissing.map((id, index) => ({ id: randomUUID(), type: kinds.get(id), assetId: id,
      x, y: 24 + index * 205, status: 'completed', noteSource: 'user' }))
    try {
      const saved = await gatewayJson(base, route, { ...postJson({ ...canvas, nodes: [...nodes, ...added] }, signal), method: 'PUT' })
      const updated = object(saved.canvas)
      if (findMissing(updated).length) throw new MiniMaxError('工作台未确认参考素材已挂载。', 502)
      return updated
    } catch (error) {
      if (attempt || !(error instanceof MiniMaxError) || error.status !== 409) throw error
      canvas = await readCanvas()
    }
  }
}

const renderPhases: Record<string, string> = {
  preparing: '准备渲染', loading: '加载模型', encoding: '处理提示词', sampling: '采样中', decoding: '解码画面', saving: '保存作品',
}

function parseActiveJobs(runtime: JsonObject): MiniMaxActiveJob[] {
  return array(runtime.active).flatMap((entry) => {
    const job = object(entry)
    const jobId = string(job.job_id)
    if (!jobId) return []
    const phase = string(job.phase)
    const step = numeric(job.step)
    const total = numeric(job.total)
    const progressPercent = step !== undefined && total !== undefined && total > 0 && step >= 0 && step <= total
      ? Math.floor(step / total * 100) : undefined
    return [{ jobId, modelId: string(job.model_id), modelName: string(job.model_name), phase,
      phaseLabel: phase && Object.hasOwn(renderPhases, phase) ? renderPhases[phase] : undefined,
      step, total, progressPercent, startedAt: string(job.started_at) }]
  })
}

function jobsById(jobs: MiniMaxActiveJob[]): ReadonlyMap<string, MiniMaxActiveJob> {
  return new Map(jobs.map((job) => [job.jobId, job]))
}

async function readActiveJobs(base: string, signal?: AbortSignal): Promise<MiniMaxActiveJob[]> {
  try {
    return parseActiveJobs(await gatewayJson(base, '/api/generation-status', shortRead(signal)))
  } catch {
    signal?.throwIfAborted()
    return []
  }
}

const nodeAssetIds = (node: JsonObject) => [node.assetId, ...array(node.assetIds)].flatMap((entry) => string(entry) ?? [])
const canvasNodeDone = (node: JsonObject) => COMPLETE.has(String(node.status)) && nodeAssetIds(node).length > 0

function canvasNodeLabel(node: JsonObject, stageLabel: string, run?: MiniMaxActiveJob): string {
  if (run) return run.phaseLabel ?? stageLabel
  if (node.status === 'queued') return '工作台排队中'
  if (node.status === 'waiting_upstream') return '等待上一道工序'
  return stageLabel
}

function summarizeCanvasNodes(rawNodes: JsonObject[], activeByJobId: ReadonlyMap<string, MiniMaxActiveJob>) {
  const counts: MiniMaxCanvasInspection['counts'] = {
    imageDone: 0, imageTotal: 0, videoDone: 0, videoTotal: 0, audioDone: 0, audioTotal: 0, mergeDone: 0, mergeTotal: 0,
  }
  const labels = { image: '图片', video: '视频', audio: '拟音', merge: '合成' }
  type Category = keyof typeof labels
  const running = new Map<Category, MiniMaxCanvasNodeSummary>()
  const completedImageAssetIds = new Set<string>()
  const completedVideoAssetIds = new Set<string>()
  const nodes = rawNodes.flatMap((node): MiniMaxCanvasNodeSummary[] => {
    const id = string(node.id)
    if (!id) return []
    const type = string(node.type)
    const { stage, label } = stageFor(node)
    const jobId = string(node.jobId)
    const run = jobId ? activeByJobId.get(jobId) : undefined
    const assets = nodeAssetIds(node)
    const done = canvasNodeDone(node)
    const ref = string(node.refCode) ?? string(node.ref)
    const summary = { id, ref, type, modelId: string(node.modelId), stage, stageLabel: canvasNodeLabel(node, label, run),
      status: string(node.status), pipelineState: string(node.pipelineState), assetId: assets[0], jobId,
      activePhase: run?.phase, step: run?.step, total: run?.total, progressPercent: run?.progressPercent,
      error: string(node.lastError) ?? errorMessage(node) }
    const category = stage === 'assembling' ? 'merge' : stage === 'adding_audio' ? 'audio' :
      type === 'video' ? 'video' : type === 'image' ? 'image' : undefined
    if (category) {
      counts[`${category}Total`]++
      if (done) counts[`${category}Done`]++
      const previous = running.get(category)
      if (run && !done && (!previous || previous.activePhase !== 'sampling' && run.phase === 'sampling')) running.set(category, summary)
    }
    if (done && type === 'image') for (const id of assets) completedImageAssetIds.add(id)
    if (done && type === 'video') for (const id of assets) completedVideoAssetIds.add(id)
    return [summary]
  })
  const categories: Category[] = ['image', 'video', 'audio', 'merge']
  const stageSummary = categories.flatMap((category) => {
    const total = counts[`${category}Total`]
    if (!total) return []
    const done = counts[`${category}Done`]
    const count = `${labels[category]} ${done}/${total}${done === total ? ' 已完成' : ''}`
    const node = running.get(category)
    if (!node) return [count]
    const steps = node.activePhase === 'sampling' && node.progressPercent !== undefined
      ? ` ${node.progressPercent}% (${node.step}/${node.total})` : ''
    return [count, `${labels[category]} ${node.ref ?? node.id} ${node.stageLabel}${steps}`]
  }).join(' · ') || '暂无制作节点'
  return { counts, stageSummary, nodes, completedImageAssetIds: [...completedImageAssetIds], completedVideoAssetIds: [...completedVideoAssetIds] }
}

async function readCanvasDocument(base: string, canvasId: string, signal?: AbortSignal): Promise<JsonObject> {
  const data = await gatewayJson(base, `/api/canvases/${pathId(canvasId)}`, shortRead(signal))
  return object(data.canvas ?? data)
}

function inspectCanvasDocument(canvasId: string, canvas: JsonObject, activeJobs: MiniMaxActiveJob[]): MiniMaxCanvasInspection {
  return { id: string(canvas.id) ?? canvasId, title: string(canvas.title), revision: numeric(canvas.revision),
    ...summarizeCanvasNodes(array(canvas.nodes).map(object), jobsById(activeJobs)) }
}

export async function inspectMiniMaxCanvas(canvasId: string, settings?: GatewaySettings, signal?: AbortSignal): Promise<MiniMaxCanvasInspection> {
  const base = getGatewayUrl(settings)
  const [canvas, activeJobs] = await Promise.all([readCanvasDocument(base, canvasId, signal), readActiveJobs(base, signal)])
  return inspectCanvasDocument(canvasId, canvas, activeJobs)
}

type MiniMaxWorkbenchInspection = Awaited<ReturnType<typeof checkMiniMaxHealth>> & {
  models: ReturnType<typeof summarizeModels>
  activeJobs: MiniMaxActiveJob[]
  canvas?: MiniMaxCanvasInspection
  recentCanvases?: { id: string; title?: string }[]
  canvasError?: string
}

export async function inspectMiniMaxWorkbench({ canvasId, settings, signal }: {
  canvasId?: string; settings?: GatewaySettings; signal?: AbortSignal
} = {}): Promise<MiniMaxWorkbenchInspection> {
  const { health, models, activeJobs } = await readMiniMaxHealth(settings, signal)
  signal?.throwIfAborted()
  const status = { ...health, models, activeJobs }
  if (!health.online) return status
  const selected = string(canvasId)
  try {
    if (selected) {
      const canvas = await readCanvasDocument(health.gatewayUrl, selected, signal)
      return { ...status, canvas: inspectCanvasDocument(selected, canvas, activeJobs) }
    }
    const data = await gatewayJson(health.gatewayUrl, '/api/canvases', shortRead(signal))
    const recentCanvases = array(data.canvases).map(object).flatMap((canvas) => {
      const id = string(canvas.id)
      return id ? [{ id, title: string(canvas.title) }] : []
    }).slice(0, 5)
    return { ...status, recentCanvases }
  } catch (error) {
    signal?.throwIfAborted()
    return { ...status, canvasError: error instanceof Error ? error.message : '无法查询工作台画布' }
  }
}

async function followDirector(base: string, route: string, result: JsonObject, before: Map<unknown, JsonObject>,
  request: DirectorInput, options: JobWaitOptions, signal: AbortSignal, update: RenderUpdate): Promise<MessageMedia> {
  const seed = new Set([...array(result.created_node_ids), ...array(result.touched_node_ids), ...array(result.active_node_ids)])
  if (!seed.size) throw new MiniMaxError('导演没有派发可追踪的画布节点', 502)
  let emptyPolls = 0
  const retried = new Set<string>()
  for (;;) {
    const readCanvas = async () => object((await gatewayJson(base, route, { signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) })).canvas)
    const canvas = await checkedRead(readCanvas, signal, () => update('director_planning', '正在恢复工作台连接'))
    const nodes = array(canvas.nodes).map(object)
    const edges = array(canvas.edges).map(object)
    const changed = (node: JsonObject) => {
      const prior = before.get(node.id)
      return !prior || prior.jobId !== node.jobId || prior.assetId !== node.assetId || prior.status !== node.status ||
        prior.pipelineState !== node.pipelineState
    }
    const ids = new Set(seed)
    let size: number
    do {
      size = ids.size
      for (const edge of edges) if (ids.has(edge.sourceId)) {
        const target = nodes.find((node) => node.id === edge.targetId)
        if (target && changed(target)) ids.add(target.id)
      }
      const pipelines = new Set(nodes.filter((node) => ids.has(node.id) && node.pipelineId).map((node) => node.pipelineId))
      for (const node of nodes) if (pipelines.has(node.pipelineId) && changed(node)) ids.add(node.id)
    } while (ids.size !== size)
    const related = nodes.filter((node) => ids.has(node.id) && changed(node))
    const stages = (node: JsonObject) => stageFor(node).stage
    const assemblies = related.filter((node) => stages(node) === 'assembling')
    const upscales = related.filter((node) => stages(node) === 'upscaling' && node.modelId === 'nomos2x_video')
    const images = related.filter((node) => node.type === 'image')
    const terminalImages = images.filter((node) => !edges.some((edge) =>
      edge.sourceId === node.id && images.some((child) => child.id === edge.targetId)))
    const candidates = request.kind === 'image' ? terminalImages : assemblies.length ? assemblies : upscales
    const failed = (node: JsonObject) => FAILED.has(String(node.status)) || FAILED.has(String(node.pipelineState))
    const active = related.filter((node) => !canvasNodeDone(node) && !failed(node) &&
      (['queued', 'running', 'submitting', 'waiting_upstream', 'generating'].includes(String(node.status)) ||
       ['queued', 'running', 'waiting_upstream'].includes(String(node.pipelineState))))
    const ready = candidates.length && candidates.every(canvasNodeDone) && !active.length ? candidates.at(-1) : undefined
    if (ready) {
      const assetId = nodeAssetIds(ready)[0]!
      return mediaOf({ asset_id: assetId, type: request.kind, model_id: ready.modelId, title: request.projectName },
        { kind: request.kind, jobId: string(ready.jobId) ?? '', prompt: request.task })!
    }
    const error = related.find((node) => terminalJobFailure(node.status) || terminalJobFailure(node.pipelineState)) ?? (active.length ? undefined : candidates.find(failed))
    if (error) {
      const nodeId = string(error.id)
      const jobId = string(error.jobId)
      const stage = stageFor(error)
      const alreadyRetried = !nodeId || retried.has(nodeId) || retried.size >= 2
      let reason = errorMessage(error) ?? string(error.lastError) ?? '工作台节点未完成'
      let stopped = terminalJobFailure(error.status) || terminalJobFailure(error.pipelineState)
      update(stage.stage, `${options.recoveryName ?? 'Bot'} 正在检查渲染问题`)
      if (jobId && stopped) {
        const job = await checkedRead(() => readJob(base, jobId, AbortSignal.any([signal, AbortSignal.timeout(8_000)])), signal,
          () => update(stage.stage, '正在重新查询工作台任务'))
        if (!FAILED.has(job.status) && !COMPLETE.has(job.status)) {
          await delay(options.pollIntervalMs ?? 2_000, undefined, { signal })
          continue
        }
        if (COMPLETE.has(job.status)) {
          const media = candidates.length === 1 && candidates[0]?.id === nodeId && !active.length ? job.media?.find((asset) => asset.kind === request.kind) : undefined
          if (media) return media
        }
        stopped = terminalJobFailure(job.status)
        if (job.error) reason = job.error
      }
      const canRetry = !!nodeId && canvasIdPattern.test(nodeId) && !alreadyRetried && stopped && !blockedRender.test(reason)
      if (!await diagnose(options, { phase: 'node', error: reason, model: string(error.modelId), canRetry }, signal) || !nodeId) throw new MiniMaxError(reason, 502)
      // Recheck the exact node after diagnosis before sending a single rerun.
      const current = array((await checkedRead(readCanvas, signal, () => update(stage.stage, '正在重新查询画布节点'))).nodes).map(object).find((node) => node.id === nodeId)
      if (!current || current.jobId !== error.jobId || current.status !== error.status || current.pipelineState !== error.pipelineState) continue
      retried.add(nodeId)
      update(stage.stage, `${options.recoveryName ?? 'Bot'} 正在重新运行这个制作步骤`)
      try {
        await gatewayJson(base, `${route}/agent/rerun`, postJson({ node_id: nodeId }, AbortSignal.any([signal, AbortSignal.timeout(30_000)])))
      } catch (failure) {
        signal.throwIfAborted()
        if (!retryReadError(failure)) throw failure
        update(stage.stage, '正在确认工作台有没有收到重跑请求')
      }
      emptyPolls = 0
      await delay(options.pollIntervalMs ?? 2_000, undefined, { signal })
      continue
    }
    if (!active.length && ++emptyPolls >= 3) throw new MiniMaxError('导演当前未产生符合要求的成品，请打开项目画布查看节点', 502)
    if (active.length) emptyPolls = 0
    if (active.length) {
      const activeByJobId = jobsById(await readActiveJobs(base, signal))
      const running = active.find((node) => activeByJobId.has(String(node.jobId))) ??
        active.find((node) => ['running', 'submitting', 'generating'].includes(String(node.status))) ?? active[0]!
      const stage = stageFor(running)
      const run = activeByJobId.get(String(running.jobId))
      const samplingProgress = run?.phase === 'sampling' ? run.progressPercent : undefined
      const ref = string(running.refCode) ?? string(running.ref)
      const label = run?.phase === 'sampling' && ref ? `${ref} ${canvasNodeLabel(running, stage.label, run)}` : canvasNodeLabel(running, stage.label, run)
      update(stage.stage, label, samplingProgress, summarizeCanvasNodes(related, activeByJobId).stageSummary)
    }
    await delay(options.pollIntervalMs ?? 2_000, undefined, { signal })
  }
}

export async function runMiniMaxDirector(input: DirectorInput, target: Pick<RenderTask, 'conversationId' | 'messageId' | 'agentId'>,
  onUpdate: (task: RenderTask) => void, options: JobWaitOptions = {}): Promise<RenderTask> {
  const request = parseDirectorInput(input)
  const startedAt = Date.now()
  let task: RenderTask = {
    ...target, id: options.retryTaskId ?? randomUUID(), kind: request.kind, aspectRatio: request.aspectRatio!, prompt: request.task,
    stage: 'queued', stageLabel: '正在连接 MiniMaxH3…', progress: 0, startedAt, updatedAt: startedAt, request,
  }
  onUpdate(task)
  const update: RenderUpdate = (stage, stageLabel, samplingProgress, detail) => {
    task = { ...task, stage, stageLabel, progress: stage === 'completed' ? 100 : samplingProgress ?? 0, samplingProgress, detail, updatedAt: Date.now() }
    onUpdate(task)
  }
  const limit = AbortSignal.timeout(options.timeoutMs ?? 45 * 60_000)
  const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit
  const recoveryName = options.recoveryName ?? 'Bot'
  let diagnosed = false
  let phase: RenderIncident['phase'] = 'setup'
  const recovery = { ...options, diagnoseRender: async (incident: RenderIncident, activeSignal: AbortSignal) => {
    diagnosed = true
    return options.diagnoseRender?.(incident, activeSignal)
  } }
  try {
    const base = getGatewayUrl(options.settings)
    const project = await checkedRead(() => ensureProjectCanvas({ projectName: request.projectName || 'CrewDesk · ' + target.conversationId,
      canvasId: request.canvasId, premise: request.premise }, options.settings, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
    signal, () => update('queued', '正在重新连接 MiniMaxH3'))
    task = { ...task, canvasId: project.id, canvasTitle: project.title, request: { ...request, canvasId: project.id, projectName: project.title } }
    update('director_planning', '导演排片中')
    const route = '/api/canvases/' + project.id
    const readCanvas = () => checkedRead(async () => object((await gatewayJson(base, route,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) })).canvas), signal,
    () => update('director_planning', '正在恢复画布连接'))
    let canvas = await readCanvas()
    phase = 'dispatch'
    let lowEffort: boolean = false
    if (options.recoverEmptyCanvas && canvas.revision === 1 && Array.isArray(canvas.nodes) && canvas.nodes.length === 0) {
      update('director_planning', `正在唤醒 ${recoveryName} 检查原任务`)
      lowEffort = await diagnose(recovery, { phase, error: '上一次派单已停止，项目画布仍在初始版本，无节点或已提交的工作', unchangedCanvas: true, canRetry: true }, signal)
      if (!lowEffort) throw new MiniMaxError('原任务未确认可以重新派单。', 409)
      canvas = await readCanvas()
      if (canvas.revision !== 1 || !Array.isArray(canvas.nodes) || canvas.nodes.length) throw new MiniMaxError('原画布已有更新，请查看工作台接单状态。', 409)
    }
    if (request.referenceAssetIds?.length) {
      update('director_planning', '正在核对指定参考素材')
      canvas = await attachCanvasReferences(base, route, canvas, request.referenceAssetIds, readCanvas, signal)
    }
    let result: JsonObject
    for (let attempt = 0;; attempt++) {
      diagnosed = false
      try {
        result = await dispatchDirector(base, route, canvas, request, AbortSignal.any([signal, AbortSignal.timeout(240_000)]), update, lowEffort)
        break
      } catch (error) {
        signal.throwIfAborted()
        const reason = error instanceof Error ? error.message : '工作台未返回派单回执'
        const code = error instanceof MiniMaxError ? error.code : undefined
        const refusedBeforeRun = ['DIRECTOR_BUSY', 'PLAN_EXPIRED', 'CANVAS_REVISION_CONFLICT'].includes(code ?? '')
        const blocked = blockedRender.test(reason)
        const uncertain = !refusedBeforeRun && !blocked && (retryReadError(error) || !(error instanceof MiniMaxError))
        update('director_planning', `正在唤醒 ${recoveryName} 检查工作台回执`)
        const latest = uncertain ? await readCanvas() : undefined
        const changed = latest && (latest.revision !== canvas.revision || JSON.stringify(latest.nodes) !== JSON.stringify(canvas.nodes))
        const settledPlan = error instanceof MiniMaxError && error.directorEnded &&
          ['CANVAS_DIRECTOR_ERROR', 'DIRECTOR_EMPTY_RECEIPT', 'DIRECTOR_EMPTY_REPLY', 'INVALID_CANVAS_TOOL', 'INVALID_CANVAS_PLAN'].includes(code ?? '')
        const safePlanRetry: boolean = settledPlan && !!latest && typeof canvas.revision === 'number' && !changed && !lowEffort
        const canRetry = attempt < 2 && (refusedBeforeRun || safePlanRetry)
        if (!await diagnose(recovery, { phase, error: reason, code, unchangedCanvas: latest ? !changed : undefined, canRetry }, signal)) {
          if (latest && !settledPlan) throw new MiniMaxError(changed ? '画布已有变动，请在工作台确认这一笔制作。' : '工作台回执暂未确认，请在项目画布查看。', 502)
          throw error
        }
        lowEffort ||= safePlanRetry
        update('director_planning', safePlanRetry ? `${recoveryName}已确认原计划未执行，正在重新规划` : '工作台刚才没有接单，正在重新提交')
        await delay(400 * (attempt + 1), undefined, { signal })
        canvas = await readCanvas()
        if (safePlanRetry && latest && (canvas.revision !== latest.revision || JSON.stringify(canvas.nodes) !== JSON.stringify(latest.nodes))) {
          throw new MiniMaxError('画布在重新派单前已有变动，请查看工作台。', 409)
        }
      }
    }
    const before = new Map(array(canvas.nodes).map(object).map((node) => [node.id, node]))
    phase = 'tracking'
    diagnosed = false
    const media = await followDirector(base, route, result, before, request, recovery, signal, update)
    task = { ...task, media }
    update('completed', '渲染完成')
  } catch (err) {
    const message = err instanceof Error ? err.message : '制作请求失败'
    if (!diagnosed && !signal.aborted && options.diagnoseRender) {
      update('director_planning', `正在唤醒 ${recoveryName} 检查制作异常`)
      await diagnose(recovery, { phase, error: message, code: err instanceof MiniMaxError ? err.code : undefined, canRetry: false }, signal).catch(() => undefined)
    }
    const error = options.signal?.aborted ? '已停止等待，可在项目画布查看任务' :
      err instanceof DOMException && err.name === 'TimeoutError' ? '等待制作超时，可在项目画布查看任务' :
      /(?:api.?key|llm.*(?:key|密钥)|未配置.*(?:key|密钥))/i.test(message) ? 'MiniMaxH3 导演缺少 LLM 密钥，请先在导演端配置。' : message
    task = { ...task, error }
    update('failed', '制作暂未完成')
  }
  return task
}

async function dispatchDirector(base: string, route: string, canvas: JsonObject, request: DirectorInput, signal: AbortSignal, update: RenderUpdate, lowEffort: boolean): Promise<JsonObject> {
  const references = [...new Set(request.referenceAssetIds ?? [])]
  const byAsset = new Map(array(canvas.nodes).map(object).filter((node) => string(node.refCode)).map((node) => [node.assetId, String(node.refCode)]))
  const selected = references.flatMap((id) => byAsset.get(id) ?? [])
  if (selected.length !== references.length || new Set(selected).size !== references.length) {
    throw new MiniMaxError('参考素材未在目标画布获得有效且独立的编号，未提交导演派单。', 400, 'REFERENCE_CODES_MISSING')
  }
  const target = request.kind === 'image' ? '由导演按图像工作流生成并交付目标图片' :
    '使用导演原生托管流程，视频统一 480p、fast: false，按需配物理拟音和台词（无 BGM），由系统自动派生 Nomos 2× 及多镜 video_concat，交付最终完成节点'
  const task = [
    `新增本次交付的节点并运行，保留现有任务和素材。目标比例 ${request.aspectRatio}，${target}。`,
    selected.length ? `本次指定的参考素材在当前画布编号为 ${selected.join('、')}。工具引用只使用这些实际画布编号。` : '',
    request.audioPrompt ? `音频要求：${request.audioPrompt}` : '',
    request.task,
  ].filter(Boolean).join('\n')
  const response = await gatewayFetch(base, `${route}/agent/dispatch`,
    postJson({ task, auto_execute: true, autopilot_mode: true, selected_refs: [...new Set(selected)],
      ...(lowEffort ? { reasoning_effort: 'low' } : {}),
    }, signal))
  if (!response.ok) {
    const data = object(await response.json().catch(() => undefined))
    throw new MiniMaxError(errorMessage(data) ?? `导演派单返回 HTTP ${response.status}`, response.status, string(data.error_code) ?? string(data.code))
  }
  let result: JsonObject = {}
  if (response.headers.get('content-type')?.includes('application/json')) {
    result = object(await response.json())
    if (result.ok === false) throw new MiniMaxError(errorMessage(result) ?? '导演拒绝了派单', 502, string(result.error_code) ?? string(result.code), true)
  } else {
    const stream = response.body?.pipeThrough(new TextDecoderStream())
    if (!stream) throw new MiniMaxError('导演没有返回派单事件', 502)
    const reader = stream.getReader()
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        buffer += done ? '\n\n' : value
        if (buffer.length > 8_000_000) throw new MiniMaxError('导演事件超出大小上限', 502)
        const frames = buffer.split(/\r?\n\r?\n/)
        buffer = frames.pop() ?? ''
        for (const frame of frames) {
          const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
          if (!data || data === '[DONE]') continue
          const event = object(JSON.parse(data))
          if (event.type === 'error' || event.ok === false) throw new MiniMaxError(errorMessage(event) ?? '导演拒绝了派单', 502, string(event.error_code) ?? string(event.code), true)
          if (event.type === 'result') result = event
          if (event.type === 'status') update('director_planning', string(event.text)?.slice(0, 90) ?? '导演正在规划…')
        }
        if (done) break
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }
  const planId = string(result.plan_id)
  if (planId) {
    const preview = array(result.plan).map(object)
    if (preview.some((action) => /删除|移除|清空|移除素材|delete|remove/i.test(string(action.label) ?? ''))) {
      throw new MiniMaxError('导演计划含删除操作，请在项目画布确认。', 409)
    }
    const actionIndices = (Array.isArray(result.action_indices) ? result.action_indices : array(result.plan).map((item) => object(item).index))
      .filter((index) => Number.isSafeInteger(index) && Number(index) >= 0)
    if (!actionIndices.length) throw new MiniMaxError('导演没有返回可确认的步骤', 502)
    result = await gatewayJson(base, `${route}/agent/execute`, postJson({ plan_id: planId, action_indices: actionIndices }, signal))
  }
  return result
}
