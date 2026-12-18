import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkMiniMaxHealth, ensureProjectCanvas, fetchMiniMaxAsset, getGatewayUrl, getMiniMaxAsset, inspectMiniMaxCanvas, inspectMiniMaxWorkbench, listMiniMaxAssets, listMiniMaxModels, MINIMAX_OFFLINE, runMiniMaxDirector, submitAndWaitMiniMaxJob } from './minimax-bridge.js'
import type { RenderTask } from '../shared/types.js'

// Fixtures below mock transport and explicitly opt in to the media bridge.
process.env.MINIMAX_GATEWAY_URL = 'http://studio.test'

test('Gateway connection refusal returns a nonfatal Chinese health status and tool errors', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('ECONNREFUSED') })
  const health = await checkMiniMaxHealth()
  assert.equal(health.online, false)
  assert.equal(health.comfyAvailable, false)
  assert.equal(health.error, MINIMAX_OFFLINE)
  await assert.rejects(listMiniMaxAssets(), { message: MINIMAX_OFFLINE })
  await assert.rejects(submitAndWaitMiniMaxJob({ tool: 'generate_image', prompt: '演示' }), { message: MINIMAX_OFFLINE })
})

test('Health handles the online gateway, live queue and the separate ComfyUI error', async (t) => {
  let comfyAvailable = true
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (String(url).endsWith('/api/generation-status')) return Response.json({ ok: true, active: [{ status: 'running' }] })
    return Response.json({
      ok: comfyAvailable,
      ...(!comfyAvailable ? { error_code: 'COMFY_UNAVAILABLE', message: 'ComfyUI unreachable' } : {}),
      routes: { generate_image: { enabled: true, available: comfyAvailable } },
      catalog: [
        { model_id: 'img-demo', display_name: '图像模型', mode: 'image', tool: 'generate_image', available: comfyAvailable },
        { model_id: 'hidden', mode: 'video', tool: 'generate_video', hidden: true, available: true },
        { model_id: 'audio', mode: 'audio', tool: 'generate_speech', available: true },
      ],
    }, { status: comfyAvailable ? 200 : 503 })
  })
  assert.deepEqual(await listMiniMaxModels(), [{ id: 'img-demo', title: '图像模型', kind: 'image', tool: 'generate_image', available: true }])
  assert.deepEqual(await checkMiniMaxHealth(), { online: true, gatewayUrl: getGatewayUrl(), modelCount: 1, comfyAvailable: true, busy: true })
  comfyAvailable = false
  assert.deepEqual(await checkMiniMaxHealth(), { online: true, gatewayUrl: getGatewayUrl(), modelCount: 0, comfyAvailable: false, busy: true, error: 'ComfyUI unreachable' })
})

test('Job submission sends the exact gateway payload, polls, and returns output media for every asset', async (t) => {
  let polls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(String(url)).pathname
    if (route === '/api/jobs') {
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(String(init.body)), { tool: 'generate_video', scope: 'work', input: { prompt: '蓝鲸', model_id: 'video-demo', aspect_ratio: '3:4', quality: 'standard', count: 2, reference_asset_ids: ['ref'] } })
      return Response.json({ ok: true, job_id: 'j1', status: 'queued', tool: 'generate_video' }, { status: 202 })
    }
    if (route === '/api/jobs/j1') {
      const job = ++polls === 1 ? { status: 'running' } : { status: 'succeeded', output_asset_id: 'v1', assets: [{ asset_id: 'v2', type: 'video' }] }
      return Response.json({ ok: true, job })
    }
    assert.equal(route, '/api/jobs/j1/output')
    return Response.json({ ok: true, output: { assets: [{ asset_id: 'v1', type: 'video', name: '成片.mp4' }] } })
  })
  const result = await submitAndWaitMiniMaxJob({ tool: 'generate_video', prompt: '蓝鲸', model_id: 'video-demo', count: 2, reference_asset_ids: ['ref'], pollIntervalMs: 1 })
  assert.equal(result.jobId, 'j1')
  assert.equal(result.statusUrl, '/api/minimax/jobs/j1')
  assert.equal(polls, 2)
  assert.deepEqual(result.media?.map(({ assetId, kind }) => ({ assetId, kind })), [{ assetId: 'v1', kind: 'video' }, { assetId: 'v2', kind: 'video' }])
  assert.equal(result.media?.[0]?.url, '/api/minimax/assets/v1/file')
  assert.equal(result.media?.[0]?.thumbnailUrl, '/api/minimax/assets/v1/thumbnail')
  assert.equal(result.media?.[0]?.model, 'video-demo')
})

test('Queue-only or timed-out generation returns one job ID without submitting twice', async (t) => {
  let submits = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (String(url).endsWith('/api/jobs')) {
      submits++
      return Response.json({ ok: true, job_id: `j${submits}`, status: 'queued' }, { status: 202 })
    }
    return Response.json({ ok: true, job: { status: 'queued' } })
  })
  assert.deepEqual(await submitAndWaitMiniMaxJob({ tool: 'generate_image', prompt: '测试', timeoutMs: 0 }), { jobId: 'j1', status: 'queued', statusUrl: '/api/minimax/jobs/j1' })
  const result = await submitAndWaitMiniMaxJob({ tool: 'generate_image', prompt: '测试', timeoutMs: 10, pollIntervalMs: 50 })
  assert.deepEqual(result, { jobId: 'j2', status: 'queued', statusUrl: '/api/minimax/jobs/j2', timedOut: true })
  assert.equal(submits, 2)
})

test('Image edit sends the source asset separately from reference images and validates missing sources before submission', async (t) => {
  const source = '5fc13d39-f852-4fae-8645-c3bdd32e7026'
  let submits = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    submits++
    const { tool, input } = JSON.parse(String(init.body))
    assert.equal(tool, 'edit_image')
    assert.equal(input.source_asset_id, source)
    return Response.json({ ok: true, job_id: 'edit-submitted' }, { status: 202 })
  })
  assert.throws(() => submitAndWaitMiniMaxJob({ tool: 'edit_image', prompt: '把背景调亮', timeoutMs: 0 }),
    { code: 'SOURCE_ASSET_REQUIRED' })
  const result = await submitAndWaitMiniMaxJob({ tool: 'edit_image', prompt: '把背景调亮',
    reference_asset_ids: [`/api/minimax/assets/${source}/file`], timeoutMs: 0 })
  assert.equal(result.jobId, 'edit-submitted')
  assert.equal(submits, 1)
})

test('A batch receipt follows each child and preserves finished images when another child fails', async (t) => {
  let submits = 0
  let secondPolls = 0
  let finishedPolls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname
    if (route === '/api/jobs') {
      assert.equal(init.method, 'POST')
      submits++
      return Response.json({ ok: true, batch_id: 'batch', jobs: [{ job_id: 'first' }, { job_id: 'second' }] }, { status: 202 })
    }
    if (route === '/api/jobs/first/output') return Response.json({ ok: true, output: { asset_id: 'first-asset' } })
    if (route === '/api/jobs/first') {
      finishedPolls++
      return Response.json({ ok: true, job: { status: 'completed' } })
    }
    assert.equal(route, '/api/jobs/second')
    return Response.json({ ok: true, job: ++secondPolls === 1 ? { status: 'running', progress: 20 } : { status: 'failed' } })
  })
  const progress: number[] = []
  const result = await submitAndWaitMiniMaxJob({ tool: 'generate_image', prompt: '桌面摆拍', count: 2, pollIntervalMs: 1,
    onPoll: (job) => progress.push(job.progress ?? -1) })
  assert.equal(submits, 1)
  assert.equal(result.batchId, 'batch')
  assert.deepEqual(result.jobIds, ['first', 'second'])
  assert.deepEqual(result.media?.map((asset) => asset.assetId), ['first-asset'])
  assert.equal(result.status, 'completed')
  assert.equal(result.error, '有 1 项制作未完成')
  assert.deepEqual(progress, [60, 100])
  assert.equal(finishedPolls, 1)
})

test('Assets prefer gateway asset IDs, preserve byte ranges, and use video posters for thumbnails', async (t) => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(String(url)).pathname
    requests.push(route)
    if (route === '/api/assets') return Response.json({ ok: true, assets: [{ asset_id: 'v1', type: 'video', name: '成片.mp4' }, { asset_id: 'audio', type: 'audio' }] })
    if (route.endsWith('/thumbnail')) return new Response(null, { status: 404 })
    if (route.endsWith('/poster')) return new Response('poster', { headers: { 'content-type': 'image/jpeg' } })
    assert.equal(new Headers(init.headers).get('range'), 'bytes=0-15')
    return new Response('abcdef', { status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-15/100' } })
  })
  const assets = await listMiniMaxAssets(20)
  assert.equal(assets.length, 1)
  assert.equal(assets[0]?.assetId, 'v1')
  assert.equal((await fetchMiniMaxAsset('v1', 'thumbnail', {})).headers.get('content-type'), 'image/jpeg')
  assert.equal((await fetchMiniMaxAsset('v1', 'file', {}, 'bytes=0-15')).status, 206)
  await assert.rejects(fetchMiniMaxAsset('..', 'file', {}), { status: 400 })
  assert.deepEqual(requests, ['/api/assets', '/api/assets/v1/thumbnail', '/api/assets/v1/poster', '/api/assets/v1/file'])
})


const canvasRoute = '/api/canvases/harbor'
const target = { conversationId: 'group-video', messageId: 'message-one', agentId: 'animation' }

const parallelCanvas = {
  id: 'harbor', title: '港口', revision: 7,
  nodes: [
    ...Array.from({ length: 6 }, (_, index) => ({ id: `image-${index + 1}`, refCode: `I0${index + 1}`, type: 'image',
      status: 'completed', assetId: `image-asset-${index + 1}` })),
    ...Array.from({ length: 3 }, (_, index) => ({ id: `video-${index + 1}`, refCode: `V0${index + 1}`, type: 'video',
      modelId: 'wan22_cinema_i2v', status: 'queued', pipelineState: 'running', jobId: `video-job-${index + 1}` })),
    ...Array.from({ length: 3 }, (_, index) => ({ id: `audio-${index + 1}`, refCode: `V0${index + 4}`, type: 'video',
      pipelineKind: 'video_audio', status: 'waiting_upstream' })),
    { id: 'merge', refCode: 'V07', type: 'video', pipelineKind: 'video_merge', status: 'waiting_upstream' },
  ],
}
const videoSampling = { job_id: 'video-job-2', model_id: 'wan22_cinema_i2v', model_name: 'Wan 2.2',
  phase: 'sampling', step: 5, total: 8, started_at: '2026-12-06T01:00:00Z' }

test('Workbench inspection joins the canvas with measured GPU steps and tolerates unavailable runtime status', async (t) => {
  let queueReads = 0
  let queueUnavailable = false
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = new URL(url).pathname
    if (route === '/api/models') return Response.json({ catalog: [{ model_id: 'wan22_cinema_i2v', tool: 'generate_video', available: true }] })
    if (route === '/api/generation-status') {
      queueReads++
      return queueUnavailable ? Response.json({ error: 'temporarily unavailable' }, { status: 503 }) : Response.json({ active: [videoSampling] })
    }
    if (route === '/api/canvases') return Response.json({ canvases: Array.from({ length: 6 }, (_, index) => ({ id: `canvas-${index}`, title: `画布${index}` })) })
    assert.equal(route, canvasRoute)
    return Response.json({ canvas: parallelCanvas })
  })

  const workbench = await inspectMiniMaxWorkbench({ canvasId: 'harbor' })
  assert.equal(queueReads, 1)
  assert.equal(workbench.online, true)
  assert.equal(workbench.busy, true)
  assert.equal(workbench.models[0]?.id, videoSampling.model_id)
  assert.deepEqual(workbench.activeJobs, [{ jobId: videoSampling.job_id, modelId: videoSampling.model_id, modelName: videoSampling.model_name,
    phase: 'sampling', phaseLabel: '采样中', step: 5, total: 8, progressPercent: 62, startedAt: videoSampling.started_at }])
  const canvas = await inspectMiniMaxCanvas('harbor')
  assert.deepEqual(workbench.canvas, canvas)
  assert.equal(canvas.revision, 7)
  assert.equal(canvas.title, '港口')
  assert.equal(canvas.stageSummary, '图片 6/6 已完成 · 视频 0/3 · 视频 V02 采样中 62% (5/8) · 拟音 0/3 · 合成 0/1')
  assert.deepEqual(canvas.counts, { imageDone: 6, imageTotal: 6, videoDone: 0, videoTotal: 3,
    audioDone: 0, audioTotal: 3, mergeDone: 0, mergeTotal: 1 })
  assert.deepEqual(canvas.completedImageAssetIds, ['image-asset-1', 'image-asset-2', 'image-asset-3', 'image-asset-4', 'image-asset-5', 'image-asset-6'])
  assert.deepEqual(canvas.completedVideoAssetIds, [])
  const sampling = canvas.nodes.find((node) => node.ref === 'V02')
  assert.equal(sampling?.pipelineState, 'running')
  assert.equal(sampling?.status, 'queued')
  assert.equal(sampling?.activePhase, 'sampling')
  assert.deepEqual([sampling?.step, sampling?.total, sampling?.progressPercent], [5, 8, 62])
  assert.equal(canvas.nodes.find((node) => node.ref === 'V01')?.progressPercent, undefined)
  const recent = (await inspectMiniMaxWorkbench()).recentCanvases
  assert.deepEqual(recent?.map(({ id }) => id), ['canvas-0', 'canvas-1', 'canvas-2', 'canvas-3', 'canvas-4'])
  queueUnavailable = true
  const withoutGpu = await inspectMiniMaxCanvas('harbor')
  assert.equal(withoutGpu.nodes.find((node) => node.ref === 'V02')?.stageLabel, '工作台排队中')
  assert.deepEqual(withoutGpu.completedImageAssetIds, canvas.completedImageAssetIds)
})

test('Asset reads cap the list at 50 and retrieve old assets directly with a list fallback', async (t) => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { pathname, search } = new URL(url)
    requests.push(pathname + search)
    if (pathname === '/api/assets/old') return Response.json({ asset: { asset_id: 'old', type: 'image', title: '历史图片' } })
    if (pathname === '/api/assets/video') return Response.json({ id: 'video', kind: 'video' })
    if (pathname === '/api/assets') return Response.json({ assets: [{ asset_id: 'recent', type: 'image' }] })
    return Response.json({ ok: false, error: 'missing' }, { status: 404 })
  })
  assert.deepEqual((await listMiniMaxAssets(100)).map((asset) => asset.assetId), ['recent'])
  assert.equal((await getMiniMaxAsset('old'))?.url, '/api/minimax/assets/old/file')
  assert.equal((await getMiniMaxAsset('video'))?.kind, 'video')
  assert.equal((await getMiniMaxAsset('recent'))?.assetId, 'recent')
  assert.equal(await getMiniMaxAsset('missing'), undefined)
  assert.deepEqual(requests, ['/api/assets?limit=50', '/api/assets/old', '/api/assets/video', '/api/assets/recent',
    '/api/assets?limit=50', '/api/assets/missing', '/api/assets?limit=50'])
})

function events(...items: object[]): Response {
  const data = new TextEncoder().encode(items.map((item) => 'data: ' + JSON.stringify(item) + '\r\n\r\n').join(''))
  return new Response(new ReadableStream({
    start(controller) {
      for (let start = 0; start < data.length; start += 9) controller.enqueue(data.slice(start, start + 9))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

test('Project canvas initialization is serialized and reuses the existing title without overwriting nodes or memory', async (t) => {
  let id = ''
  let premise = ''
  let creates = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname
    if (route === '/api/canvases') return Response.json({ ok: true, canvases: id ? [{ id, title: '雨夜街道' }] : [] })
    if (route.endsWith('/memory')) {
      if (init.method === 'PUT') premise = JSON.parse(String(init.body)).premise
      return Response.json({ ok: true, memory: { premise } })
    }
    assert.equal(init.method, 'PUT')
    assert.deepEqual(JSON.parse(String(init.body)), { title: '雨夜街道', nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, revision: 0 })
    id = route.split('/').at(-1)!
    creates++
    return Response.json({ ok: true, canvas: { id } })
  })
  const input = { projectName: '雨夜街道', premise: '夜色中的街道' }
  const [first, second] = await Promise.all([ensureProjectCanvas(input), ensureProjectCanvas(input)])
  assert.deepEqual(first, second)
  assert.match(first.id, /^proj-project-[a-f0-9]{16}$/)
  assert.deepEqual(await ensureProjectCanvas({ ...input, premise: '新要求' }), first)
  assert.equal(premise, '夜色中的街道')
  assert.equal(creates, 1)
})

test('Director follows a confirmed image plan and skips untouched existing assets', async (t) => {
  const updates: RenderTask[] = []
  let dispatched = false
  const old = { id: 'reference', refCode: 'I1', type: 'image', assetId: 'old-image', status: 'completed' }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname
    if (route === '/api/canvases') return Response.json({ canvases: [{ id: 'harbor', title: '港口' }] })
    if (route.endsWith('/memory')) return Response.json({ memory: { premise: '已建立项目' } })
    if (route === canvasRoute) return Response.json({ canvas: { nodes: dispatched ?
      [old, { id: 'new', type: 'image', status: 'completed', assetId: 'final-image' }] : [old] } })
    if (route.endsWith('/agent/dispatch')) {
      const body = JSON.parse(String(init.body))
      assert.match(body.task, /3:4/)
      assert.match(body.task, /素材构图/)
      assert.deepEqual(body.selected_refs, ['I1'])
      assert.equal(body.auto_execute, true)
      assert.equal(body.autopilot_mode, true)
      return events({ type: 'status', text: '正在排布' }, { type: 'result', plan_id: 'p1', plan: [{ index: 0 }] })
    }
    assert.equal(route, canvasRoute + '/agent/execute')
    assert.deepEqual(JSON.parse(String(init.body)), { plan_id: 'p1', action_indices: [0] })
    dispatched = true
    return Response.json({ ok: true, touched_node_ids: ['new'] })
  })
  const result = await runMiniMaxDirector({ kind: 'image', task: '参考素材构图', projectName: '港口',
    aspectRatio: '3:4', referenceAssetIds: ['old-image'] }, target, (task) => updates.push(task), { pollIntervalMs: 1 })
  assert.equal(result.stage, 'completed')
  assert.equal(result.canvasId, 'harbor')
  assert.equal(result.media?.assetId, 'final-image')
  assert.equal(updates.at(-1)?.progress, 100)
})

for (const omitSecondCode of [false, true]) {
  test(omitSecondCode ? 'Director refuses to dispatch if one attached reference has no canvas code' :
    'Director attaches two missing image references before dispatch and sends both canvas codes', async (t) => {
    const refs = ['source-img-1', 'source-img-2']
    const requested: { attachmentWrites: number; dispatches: number } = { attachmentWrites: 0, dispatches: 0 }
    let canvas: { revision: number; nodes: Record<string, unknown>[] } = { revision: 1, nodes: [] }
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit = {}) => {
      const route = new URL(url).pathname
      if (route === '/api/canvases') return Response.json({ canvases: [{ id: 'harbor', title: '港口' }] })
      if (route.endsWith('/memory')) return Response.json({ memory: { premise: '已建立项目' } })
      if (route.startsWith('/api/assets/')) {
        const id = route.split('/').at(-1)
        assert.ok(id && refs.includes(id))
        return Response.json({ asset: { asset_id: id, type: 'image' } })
      }
      if (route === canvasRoute && init.method === 'PUT') {
        requested.attachmentWrites++
        const payload = JSON.parse(String(init.body))
        assert.equal(payload.revision, 1)
        assert.deepEqual(payload.nodes.map((node: Record<string, unknown>) => node.assetId), refs)
        canvas = { revision: 2, nodes: payload.nodes.map((node: Record<string, unknown>, i: number) =>
          ({ ...node, refCode: omitSecondCode && i === 1 ? undefined : 'I0' + (i + 1) })) }
        return Response.json({ canvas })
      }
      if (route === canvasRoute) return Response.json({ canvas })
      if (route.endsWith('/agent/dispatch')) {
        requested.dispatches++
        const body = JSON.parse(String(init.body))
        assert.deepEqual(body.selected_refs, ['I01', 'I02'])
        assert.match(body.task, /I01、I02/)
        canvas.nodes.push({ id: 'finished-video', type: 'video', modelId: 'video_concat', status: 'completed', assetId: 'video-result' })
        return events({ type: 'result', touched_node_ids: ['finished-video'] })
      }
      throw new Error('Unexpected gateway route: ' + route)
    })
    const result = await runMiniMaxDirector({ kind: 'video', task: '按两张参考图改版', projectName: '港口',
      aspectRatio: '3:4', referenceAssetIds: refs }, target, () => {}, { pollIntervalMs: 1, timeoutMs: 1_000 })
    assert.equal(requested.attachmentWrites, 1)
    assert.equal(requested.dispatches, omitSecondCode ? 0 : 1)
    if (omitSecondCode) {
      assert.equal(result.stage, 'failed')
      assert.match(result.error ?? '', /未提交导演派单/)
    } else {
      assert.equal(result.stage, 'completed')
      assert.equal(result.media?.assetId, 'video-result')
    }
  })
}


test('A render shows sampling progress only for its own job and uses measured steps without stage estimates', async (t) => {
  const updates: RenderTask[] = []
  let dispatched = false
  let reads = 0
  const live = { id: 'sample', type: 'image', status: 'running', jobId: 'sample-job', progress: 83 }
  const samples = [
    { phase: 'loading', step: 2, total: 10 },
    { phase: 'sampling', step: 12, total: 5 },
    { phase: 'sampling', step: 5, total: 12 },
    { phase: 'decoding', step: 12, total: 12 },
  ]
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = new URL(url).pathname
    if (route === '/api/canvases') return Response.json({ ok: true, canvases: [{ id: 'harbor', title: '港口' }] })
    if (route.endsWith('/memory')) return Response.json({ memory: { premise: '港口' } })
    if (route === canvasRoute) return Response.json({ canvas: { nodes: !dispatched ? [] : reads < samples.length ? [live] :
      [{ ...live, status: 'completed', assetId: 'finished-image' }] } })
    if (route.endsWith('/agent/dispatch')) { dispatched = true; return Response.json({ touched_node_ids: ['sample'] }) }
    assert.equal(route, '/api/generation-status')
    return Response.json({ active: [{ job_id: 'other-job', phase: 'sampling', step: 9, total: 10 },
      { job_id: 'sample-job', ...samples[reads++] }] })
  })
  const result = await runMiniMaxDirector({ kind: 'image', task: '港口插画', projectName: '港口' }, target,
    (task) => updates.push(task), { pollIntervalMs: 1 })
  assert.equal(result.stage, 'completed')
  assert.equal(result.progress, 100)
  assert.deepEqual(updates.map(({ samplingProgress }) => samplingProgress).filter((value) => value !== undefined), [41])
  assert.equal(updates.find((task) => task.stageLabel === '加载模型')?.samplingProgress, undefined)
  assert.equal(updates.find((task) => task.stageLabel === '解码画面')?.samplingProgress, undefined)
})

test('Director tracks the actual GPU job among multiple queued video nodes', async (t) => {
  let dispatched = false
  let polls = 0
  const older = { id: 'old', type: 'image', status: 'completed', assetId: 'unrelated' }
  const updates: RenderTask[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = new URL(url).pathname
    if (route === '/api/canvases') return Response.json({ canvases: [{ id: 'harbor', title: '港口' }] })
    if (route.endsWith('/memory')) return Response.json({ memory: { premise: '港口' } })
    if (route.endsWith('/agent/dispatch')) {
      dispatched = true
      return Response.json({ touched_node_ids: parallelCanvas.nodes.map((node) => node.id) })
    }
    if (route === '/api/generation-status') {
      polls++
      return Response.json({ active: [videoSampling] })
    }
    assert.equal(route, canvasRoute)
    const nodes = !dispatched ? [] : !polls ? parallelCanvas.nodes : parallelCanvas.nodes.map((node) => ({ ...node,
      status: 'completed', assetId: `${node.id}-asset` }))
    return Response.json({ canvas: { nodes: [older, ...nodes] } })
  })
  const result = await runMiniMaxDirector({ kind: 'video', task: '港口短片', projectName: '港口' }, target,
    (update) => updates.push(update), { pollIntervalMs: 1 })
  assert.equal(result.media?.assetId, 'merge-asset')
  assert.equal(polls, 1)
  const sampling = updates.find((task) => task.stage === 'generating_480p')
  assert.equal(sampling?.stageLabel, 'V02 采样中')
  assert.equal(sampling?.samplingProgress, 62)
  assert.equal(sampling?.progress, 62)
  assert.equal(sampling?.detail, '图片 6/6 已完成 · 视频 0/3 · 视频 V02 采样中 62% (5/8) · 拟音 0/3 · 合成 0/1')
})

test('Missing director credentials do not trigger direct video jobs', async (t) => {
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = new URL(url).pathname
    calls.push(route)
    if (route === '/api/canvases') return Response.json({ canvases: [{ id: 'harbor', title: '港口' }] })
    if (route.endsWith('/memory')) return Response.json({ memory: { premise: '港口' } })
    if (route === canvasRoute) return Response.json({ canvas: { nodes: [] } })
    return events({ type: 'error', error_code: 'DIRECTOR_API_KEY_REQUIRED', message: '未配置导演 API Key' })
  })
  const result = await runMiniMaxDirector({ kind: 'video', task: '雨夜', projectName: '港口' }, target, () => {}, { pollIntervalMs: 1 })
  assert.equal(result.stage, 'failed')
  assert.match(result.error ?? '', /缺少 LLM 密钥/)
  assert.equal(result.media, undefined)
  assert.ok(!calls.includes('/api/jobs'))
})

test('A render checks the failed job and reruns only its own failed node without showing a terminal state', async (t) => {
  const updates: RenderTask[] = []
  const outdated = { id: 'old-node', type: 'image', status: 'failed' }
  let submitted = false
  let reruns = 0
  let diagnoses = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname
    if (route === '/api/canvases') return Response.json({ ok: true, canvases: [{ id: 'harbor', title: '港口' }] })
    if (route.endsWith('/memory')) return Response.json({ memory: { premise: '港口' } })
    if (route === canvasRoute) return Response.json({ canvas: { nodes: [outdated, ...(submitted ? [reruns ?
      { id: 'own-node', type: 'image', status: 'completed', assetId: 'new-output', jobId: 'new-job' } :
      { id: 'own-node', type: 'image', status: 'failed', jobId: 'old-job', error: 'COMFY_UNAVAILABLE' }] : [])] } })
    if (route.endsWith('/agent/dispatch')) {
      submitted = true
      return Response.json({ touched_node_ids: ['own-node'] })
    }
    if (route === '/api/jobs/old-job') return Response.json({ job: { status: 'failed', error: 'COMFY_UNAVAILABLE' } })
    assert.equal(route, canvasRoute + '/agent/rerun')
    assert.deepEqual(JSON.parse(String(init.body)), { node_id: 'own-node' })
    reruns++
    return Response.json({ ok: true })
  })
  const result = await runMiniMaxDirector({ kind: 'image', task: '港口插画', projectName: '港口' }, target, (task) => updates.push(task), {
    pollIntervalMs: 1, retryTaskId: 'existing-card',
    async diagnoseRender(incident) {
      diagnoses++
      assert.deepEqual(incident, { phase: 'node', error: 'COMFY_UNAVAILABLE', model: undefined, canRetry: true })
      return 'retry'
    },
  })
  assert.equal(diagnoses, 1)
  assert.equal(reruns, 1)
  assert.equal(result.stage, 'completed')
  assert.equal(result.media?.assetId, 'new-output')
  assert.ok(updates.every((task) => task.id === 'existing-card' && task.stage !== 'failed'))
  assert.ok(updates.some((task) => task.stageLabel.includes('重新运行')))
})

test('Director retries an explicit busy rejection but does not duplicate a potentially accepted dispatch', async (t) => {
  for (const ambiguous of [false, true]) await t.test(ambiguous ? 'uncertain receipt' : 'confirmed busy rejection', async (subtest) => {
    let submissions = 0
    subtest.mock.method(globalThis, 'fetch', async (url: string) => {
      const route = new URL(url).pathname
      if (route === '/api/canvases') return Response.json({ canvases: [{ id: 'harbor', title: '港口' }] })
      if (route.endsWith('/memory')) return Response.json({ memory: { premise: '港口' } })
      if (route === canvasRoute) return Response.json({ canvas: { nodes: submissions > (ambiguous ? 0 : 1) ? [{ id: 'new', type: 'image', status: 'completed', assetId: 'result' }] : [] } })
      assert.equal(route, canvasRoute + '/agent/dispatch')
      if (++submissions > 1) return Response.json({ touched_node_ids: ['new'] })
      return ambiguous ? Response.json({ error: 'gateway closed before receipt' }, { status: 503 }) :
        Response.json({ error_code: 'DIRECTOR_BUSY', message: '导演正忙' }, { status: 429 })
    })
    const result = await runMiniMaxDirector({ kind: 'image', task: '港口插画', projectName: '港口' }, target, () => {}, { pollIntervalMs: 1 })
    assert.equal(submissions, ambiguous ? 1 : 2)
    // The busy fixture keeps the canvas unchanged until a dispatch succeeds.
    if (ambiguous) assert.match(result.error ?? '', /画布已有变动/)
    else assert.equal(result.stage, 'completed')
  })
})

test('A confirmed planner error on an unchanged canvas wakes the recovery agent and retries once at low effort', async (t) => {
  let submissions = 0
  const updates: RenderTask[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname
    if (route === '/api/canvases') return Response.json({ ok: true, canvases: [{ id: 'harbor', title: '港口' }] })
    if (route.endsWith('/memory')) return Response.json({ memory: { premise: '港口' } })
    if (route === canvasRoute) return Response.json({ canvas: submissions === 2 ?
      { revision: 2, nodes: [{ id: 'new', type: 'image', status: 'completed', assetId: 'result' }] } : { revision: 1, nodes: [] } })
    assert.equal(route, canvasRoute + '/agent/dispatch')
    const body = JSON.parse(String(init.body))
    if (++submissions === 1) {
      assert.equal(body.reasoning_effort, undefined)
      return events({ type: 'error', code: 'CANVAS_DIRECTOR_ERROR', message: '导演操作失败' })
    }
    assert.equal(body.reasoning_effort, 'low')
    return Response.json({ touched_node_ids: ['new'] })
  })
  let diagnoses = 0
  const result = await runMiniMaxDirector({ kind: 'image', task: '港口插画', projectName: '港口' }, target, (task) => updates.push(task), {
    recoveryName: '诊断助手', async diagnoseRender(incident) {
      diagnoses++
      assert.equal(incident.code, 'CANVAS_DIRECTOR_ERROR')
      assert.equal(incident.unchangedCanvas, true)
      assert.equal(incident.canRetry, true)
      return 'retry'
    },
  })
  assert.equal(diagnoses, 1)
  assert.equal(submissions, 2)
  assert.equal(result.stage, 'completed')
  assert.ok(updates.some((task) => task.stageLabel.includes('唤醒 诊断助手')))
  assert.ok(updates.every((task) => task.stage !== 'failed'))
})

test('An isolated video dispatch follows derived nodes and returns only the finished multi-shot concat', async (t) => {
  const stages: RenderTask[] = []
  let reads = 0
  const older = { id: 'older', type: 'video', modelId: 'video_concat', status: 'completed', assetId: 'old-cut' }
  const pipeline = [
    { id: 'raw', type: 'video', modelId: 'wan22_cinema_i2v', assetId: 'raw-480p' },
    { id: 'mux', type: 'video', modelId: 'video_audio_mux', assetId: 'with-audio' },
    { id: 'up', type: 'video', modelId: 'nomos2x_video', assetId: 'upscaled' },
    { id: 'cut', type: 'video', modelId: 'video_concat', assetId: 'finished-cut' },
  ]
  const snapshot = () => {
    const step = reads++ - 1
    if (step < 0) return { nodes: [older], edges: [] }
    const nodes = pipeline.map((node, index) => ({ ...node, assetId: index < step ? node.assetId : undefined,
      status: index < step ? 'completed' : index === step ? 'running' : 'waiting_upstream', progress: 50 }))
    return { nodes: [older, ...nodes], edges: pipeline.slice(1).map((node, index) => ({ sourceId: pipeline[index]!.id, targetId: node.id })) }
  }
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const route = new URL(url).pathname
    if (route === '/api/canvases') return Response.json({ canvases: [{ id: 'harbor', title: '港口' }] })
    if (route.endsWith('/memory')) return Response.json({ memory: { premise: '港口' } })
    if (route === canvasRoute) return Response.json({ canvas: snapshot() })
    if (route === '/api/generation-status') return Response.json({ active: [] })
    assert.equal(route, canvasRoute + '/agent/dispatch')
    return events({ type: 'result', touched_node_ids: ['raw'] })
  })
  const result = await runMiniMaxDirector({ kind: 'video', task: '双镜头雨夜港口', projectName: '港口' },
    target, (task) => stages.push(task), { pollIntervalMs: 1 })
  assert.equal(result.media?.assetId, 'finished-cut')
  assert.deepEqual(stages.filter((task) => task.media).map((task) => task.media?.assetId), ['finished-cut'])
  assert.deepEqual(stages.map((task) => task.stage), ['queued', 'director_planning', 'generating_480p', 'adding_audio', 'upscaling', 'assembling', 'completed'])
  assert.ok(stages.every((task, index) => task.progress >= (stages[index - 1]?.progress ?? 0)))
})
