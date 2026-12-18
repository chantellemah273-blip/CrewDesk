import { t } from '../locale.js'
import { useEffect, useState } from 'react'
import { CREATURE_COLORS, CREATURE_SHAPES } from '../../../shared/catalog'
import type { AvatarShape } from '../../../shared/types'
import { jellyPaletteFor } from '../avatar-palette'
import { Avatar } from './Avatar'

const shapeNames: Record<(typeof CREATURE_SHAPES)[number], string> = {
  whale: t("Whale", '鲸鱼'),
  round: t("Circle", '圆形'),
  cloud: t("Cloud", '云朵'),
  square: t("Sugar cube", '方糖'),
  clover: t("Clover", '四叶'),
  butterfly: t("Butterfly", '蝴蝶'),
  peach: t("Heart", '爱心'),
  flower: t("Petal", '花瓣'),
  drop: t("Droplet", '水滴'),
  dome: t("Soft blob", '软团'),
  triangle: t("Triangle", '三角'),
  house: t("House", '小屋'),
  star: t("Star", '星形'),
  devil: t("Imp", '小恶魔'),
}

const colorNames = [t("Glacier White", '冰川白'), t("Sea Salt Blue", '海盐蓝'), t("Green Grape", '青提绿'), t("Peach Pink", '蜜桃粉'), t("Amethyst Purple", '紫晶紫'), t("Honey Orange", '蜂蜜橙'), t("Cobalt Blue", '钴蓝'), t("Wave Cyan", '浪花青'), t("Grapefruit Red", '西柚红'), t("Lemon Yellow", '柠檬黄'), t("Caramel Milk", '焦糖奶'), t("Smoky Crystal", '烟灰晶')]

export function BotAppearance({
  shape,
  color,
  onShape,
  onColor,
  onDevil,
}: {
  shape: AvatarShape
  color: string
  onShape: (shape: AvatarShape) => void
  onColor: (color: string) => void
  onDevil?: () => void
}) {
  const [entering, setEntering] = useState(false)
  useEffect(() => {
    if (!entering || !onDevil) return
    const fallback = setTimeout(onDevil, 420)
    return () => clearTimeout(fallback)
  }, [entering, onDevil])

  const enterDevil = () => {
    if (!onDevil || entering) return
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) onDevil()
    else setEntering(true)
  }

  return (
    <>
      <div className="creature-grid" role="group" aria-label={t("Avatar shape", "头像形状")}>
        {CREATURE_SHAPES.filter((option) => option !== 'devil').map((option) => (
          <button
            type="button"
            key={option}
            aria-pressed={shape === option}
            aria-label={shapeNames[option]}
            title={shapeNames[option]}
            onClick={() => onShape(option)}
          >
            <Avatar shape={option} color={color} size={42} interactive={false} />
          </button>
        ))}
        {onDevil && (
          <button
            type="button"
            className="devil-choice"
            aria-label={shapeNames.devil}
            title={shapeNames.devil}
            aria-busy={entering}
            onClick={enterDevil}
          >
            <Avatar shape="devil" size={42} interactive={false} />
            {entering && (
              <span
                className="devil-entry-effect"
                aria-hidden="true"
                onAnimationEnd={(event) => {
                  if (event.target === event.currentTarget) onDevil()
                }}
              >
                <i /><i /><i /><i /><i />
              </span>
            )}
          </button>
        )}
      </div>
      <div className="palette-grid" role="group" aria-label={t("Avatar color", "头像颜色")}>
        {CREATURE_COLORS.map((option, index) => {
          const pal = jellyPaletteFor(option)
          return (
            <button
              key={option}
              type="button"
              className="jelly-swatch"
              aria-pressed={color.toLowerCase() === option}
              aria-label={colorNames[index]}
              title={colorNames[index]}
              style={{
                background: `radial-gradient(circle at 30% 28%, ${pal.core}, ${pal.mid} 58%, ${pal.edge})`,
                boxShadow: `0 2px 8px ${pal.glow}, inset 0 1px 2px rgba(255,255,255,0.65)`,
              }}
              onClick={() => onColor(option)}
            />
          )
        })}
      </div>
    </>
  )
}
