import assert from 'node:assert/strict'
import { test } from 'node:test'
import { devilJellyPalette, jellyPaletteFor } from '../client/src/avatar-palette.js'
import { AVATAR_SHAPES, DEVIL_GEOMETRY } from '../client/src/avatar-shapes.js'
import { computeDevilOrbitParts, projectSphericalSlot, turntablePose } from '../client/src/avatar-turntable.js'
import { CREATURE_COLORS, DEVIL_COLORS, SHAPES } from '../shared/catalog.js'
import { matchRole } from './presets/role-catalog.js'

const HEX_COLOR = /^#[0-9a-f]{6}$/i

test('CREATURE_COLORS 与 jellyPaletteFor 覆盖全预设与存量旧色兼容', () => {
  assert.equal(CREATURE_COLORS.length, 12)
  assert.equal(CREATURE_COLORS[0], '#ffffff')

  const seenMids = new Set<string>()
  for (const hex of CREATURE_COLORS) {
    assert.match(hex, HEX_COLOR)
    const pal = jellyPaletteFor(hex)
    for (const key of ['core', 'mid', 'edge', 'rim', 'caustic', 'belly', 'cheek', 'ink'] as const) {
      assert.match(pal[key], HEX_COLOR, `${hex}.${key} should be valid hex`)
    }
    assert.match(pal.glow, /^rgba\(\d+, \d+, \d+, 0\.\d+\)$/)
    seenMids.add(pal.mid.toLowerCase())
  }
  assert.equal(seenMids.size, CREATURE_COLORS.length)

  // White aliases share the glacier white preset
  assert.deepEqual(jellyPaletteFor('#f8fafc'), jellyPaletteFor('#ffffff'))
  assert.deepEqual(jellyPaletteFor('#FFF'), jellyPaletteFor('#ffffff'))

  // Legacy Tailwind colors & shorthand hex derive clean jelly palettes without failing
  for (const legacy of ['#ef4444', '#2563eb', '#22c55e', '#71717a', '#39f']) {
    const pal = jellyPaletteFor(legacy)
    assert.match(pal.core, HEX_COLOR)
    assert.match(pal.mid, HEX_COLOR)
    assert.match(pal.edge, HEX_COLOR)
    assert.match(pal.glow, /^rgba\(/)
  }

  // Invalid color falls back gracefully
  assert.deepEqual(jellyPaletteFor('not-a-color'), jellyPaletteFor('#48a6fa'))
})

test('全 19 种非恶魔头型在 AVATAR_SHAPES 中具备完整归一化几何与五官坐标', () => {
  const nonDevilShapes = SHAPES.filter((shape) => shape !== 'devil')
  assert.equal(nonDevilShapes.length, 19)
  assert.deepEqual(Object.keys(AVATAR_SHAPES).sort(), [...nonDevilShapes].sort())

  for (const shape of nonDevilShapes) {
    const geom = AVATAR_SHAPES[shape as keyof typeof AVATAR_SHAPES]
    assert.ok(geom.path.startsWith('M '), `${shape} path should start with M`)
    assert.ok(geom.caustic.startsWith('M '), `${shape} caustic should start with M`)
    assert.ok(geom.face.cx >= 16 && geom.face.cx <= 48, `${shape} face cx in bounds`)
    assert.ok(geom.face.cy >= 16 && geom.face.cy <= 48, `${shape} face cy in bounds`)
    assert.ok(geom.face.eyeDx > 4 && geom.face.eyeDx < 10, `${shape} eyeDx positive`)
    assert.ok(geom.face.mouthY > 3 && geom.face.mouthY < 8, `${shape} mouthY positive`)
    assert.ok(geom.shine.rx > 0 && geom.shine.ry > 0, `${shape} shine radii positive`)
  }

  const whale = AVATAR_SHAPES.whale
  assert.ok(whale.belly && whale.fin, 'whale has belly and animated fin')
  assert.ok(whale.face.spoutX !== undefined && whale.face.spoutY !== undefined, 'whale has spout anchor')
})

test('角色预设对齐新果冻色板且保留小恶魔经典紫', () => {
  const validSet = new Set(CREATURE_COLORS.map((c) => c.toLowerCase()))
  for (const name of ['财务', '文案', '图像制作', '视频制作', '声音', '调研', 'IT', '助理', '法务', '翻译', '通用助手']) {
    const { preview } = matchRole(name, [])
    assert.ok(validSet.has(preview.color.toLowerCase()), `${name} color ${preview.color} should be in CREATURE_COLORS`)
  }
  const devil = matchRole('小恶魔', [])
  assert.equal(devil.preview.shape, 'devil')
  assert.equal(devil.preview.color, DEVIL_COLORS[0])
})

test('球面 3D 投影在 0°/90°/180°/270° 具备正确可见性与对称性', () => {
  const frontLeft = projectSphericalSlot(32, 34, 20, 0, -0.32, 0)
  const frontRight = projectSphericalSlot(32, 34, 20, 0, 0.32, 0)
  assert.equal(frontLeft.visible, true)
  assert.equal(frontRight.visible, true)
  assert.ok(Math.abs((frontLeft.x + frontRight.x) / 2 - 32) < 1e-6)
  assert.equal(frontLeft.opacity, 1)

  const backMouth = projectSphericalSlot(32, 34, 20, 180, 0, 5)
  assert.equal(backMouth.visible, false)
  assert.equal(backMouth.opacity, 0)

  const sideRightEye = projectSphericalSlot(32, 34, 20, 90, -0.32, 0)
  assert.equal(sideRightEye.visible, true)
  assert.ok(sideRightEye.scaleX < 0.5 && sideRightEye.scaleX >= 0.14)

  const start = turntablePose(0)
  const mid = turntablePose(0.5)
  const end = turntablePose(1)
  assert.equal(start.yawDeg, 0)
  assert.ok(mid.hopY < -8, 'mid-turn hops upward')
  assert.ok(mid.yawDeg > 120 && mid.yawDeg < 260)
  assert.equal(end.yawDeg, 0)
  assert.equal(end.happy, true)
})

test('纯矢量紫晶果冻小恶魔具备精修弯角、3D 前后分层与专属紫晶色板', () => {
  assert.ok(DEVIL_GEOMETRY.bodyPath.startsWith('M '))
  assert.ok(DEVIL_GEOMETRY.sphereRadius > 18)

  for (const hex of DEVIL_COLORS) {
    const pal = devilJellyPalette(hex)
    for (const key of ['core', 'mid', 'edge', 'rim', 'caustic', 'hornTop', 'hornMid', 'hornBot', 'fang'] as const) {
      assert.match(pal[key], HEX_COLOR)
    }
  }

  const front = computeDevilOrbitParts(0)
  assert.equal(front.front.filter((p) => p.kind === 'horn').length, 2)
  assert.ok(front.front.filter((p) => p.kind === 'horn').every((p) => p.highlightPath?.startsWith('M ')))
  assert.equal(front.behind.filter((p) => p.kind === 'tail').length, 1)

  const back = computeDevilOrbitParts(180)
  assert.equal(back.behind.filter((p) => p.kind === 'horn').length, 2)
  assert.equal(back.front.filter((p) => p.kind === 'tail').length, 1, 'tail moves to front layer at 180° back view')

  const side = computeDevilOrbitParts(90)
  assert.equal(side.front.filter((p) => p.kind === 'horn').length, 1)
  assert.equal(side.behind.filter((p) => p.kind === 'horn').length, 1)
})
