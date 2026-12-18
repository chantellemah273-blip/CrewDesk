import { useRef, useState, type SyntheticEvent } from 'react'
import type { Message, MessageMedia } from '../../../shared/types'
import { checkBotImage } from '../api'

export function ChatImage({ asset, target, thumbnail, alt, onLoad, onReplaced }: {
  asset: MessageMedia
  target?: Pick<Message, 'conversationId' | 'id'>
  thumbnail?: boolean
  alt: string
  onLoad?: (event: SyntheticEvent<HTMLImageElement>) => void
  onReplaced?: () => void
}) {
  const [source, setSource] = useState(thumbnail ? asset.thumbnailUrl ?? asset.url : asset.url)
  const checked = useRef(false)
  return <img src={source} alt={alt} loading={thumbnail ? 'lazy' : undefined} onLoad={onLoad} onError={() => {
    if (source !== asset.url && source === asset.thumbnailUrl) {
      setSource(asset.url)
      return
    }
    if (!target || !asset.assetId || checked.current) return
    checked.current = true
    void checkBotImage(target.conversationId, target.id, asset.assetId).then(({ status }) => {
      if (status === 'withdrawn' || status === 'repaired') onReplaced?.()
      else setSource(`${asset.url}${asset.url.includes('?') ? '&' : '?'}recheck=${Date.now()}`)
    }).catch(() => undefined)
  }} />
}
