import { t } from '../locale.js'
import { useState } from 'react'
import type { Message, MessageMedia, RenderTask } from '../../../shared/types'
import { ChatImage } from './ChatImage'

export function RenderCard({ task, onPreview, imageTarget }: {
  task: RenderTask
  onPreview: (asset: MessageMedia) => void
  imageTarget?: Pick<Message, 'conversationId' | 'id'>
}) {
  const [duration, setDuration] = useState<number>()
  const [width, height] = task.aspectRatio.split(':').map(Number)
  const ratio = width && height && width > 0 && height > 0 ? width / height : 1
  const failed = task.stage === 'failed'
  const media = task.stage === 'completed' ? task.media : undefined
  const label = task.kind === 'video' ? t("Video production", '视频制作') : t("Image rendering", '图片渲染')
  const errorText = task.error === 'INVALID_CANVAS_DOCUMENT' ? t("The workbench rejected the project canvas", '工作台拒绝了项目画布') :
    task.error === '暂时无法确认工作台是否收到任务，请先看工作台队列。' ? t("Task acceptance status unknown", '接单状态未知') : task.error || t("The workbench didn't return a final output", '工作台未返回成品')

  return <section className={`render-card ${media ? 'is-complete' : failed ? 'is-failed' : 'is-waiting'}`}
    data-portrait={ratio < 1} style={{ width: `min(var(--chat-media-width), calc(${ratio} * var(--chat-media-height)), ${ratio * 48}dvh)`, aspectRatio: ratio }}
    aria-label={`${label} · ${task.aspectRatio}`}>
    {media ? <button className="render-result" type="button" onClick={() => onPreview(media)}
      aria-label={media.kind === 'video' ? t("Play final video full screen", '全屏播放成品视频') : t("View full-size final image", '查看成品大图')}>
      {media.kind === 'image' ? <ChatImage key={media.url} asset={media} target={imageTarget} alt={media.title || t("Final image", '成品图片')} /> :
        <video src={media.url} poster={media.thumbnailUrl} muted playsInline preload="metadata" aria-hidden="true" onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)} />}
      {media.kind === 'video' && <span className="render-play" aria-hidden="true">▶</span>
      }{media.kind === 'video' && duration !== undefined && Number.isFinite(duration) && <span className="video-duration">{Math.floor(duration / 60)}:{String(Math.floor(duration % 60)).padStart(2, '0')}</span>}
    </button> : failed ? <div className="render-middle">
      <strong>{t("Not completed yet", "暂未完成")}</strong>
      <p className="render-error">{errorText}</p>
    </div> : <>
      <span role="status" className="render-stage">{task.stageLabel}</span>
      <div className="render-light-field" aria-hidden="true"><div className="render-light-mask" /></div>
      {task.samplingProgress !== undefined && <span className="render-percent" role="progressbar" aria-label={t("Current step sampling progress", "当前工序采样进度")}
        aria-valuenow={task.samplingProgress} aria-valuemin={0} aria-valuemax={100}>{t("Sampling", "采样")} {task.samplingProgress}%</span>}
    </>}
  </section>
}
