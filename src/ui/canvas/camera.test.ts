import { describe, expect, it } from 'vitest'
import { isDrag, zoomedAt } from './camera'

describe('the view of the map', () => {
  it('keeps what is under the pointer in place while zooming', () => {
    const before = { x: 40, y: -10, zoom: 0.8 }
    const at = { x: 300, y: 200 }
    const after = zoomedAt(before, 1.5, at)

    expect(after.zoom).toBeCloseTo(1.2)
    expect(at.x / after.zoom - after.x).toBeCloseTo(at.x / before.zoom - before.x)
    expect(at.y / after.zoom - after.y).toBeCloseTo(at.y / before.zoom - before.y)
  })

  it('stops at both ends', () => {
    expect(zoomedAt({ x: 0, y: 0, zoom: 1 }, 100, { x: 0, y: 0 }).zoom).toBe(2.5)
    expect(zoomedAt({ x: 0, y: 0, zoom: 1 }, 0.001, { x: 0, y: 0 }).zoom).toBe(0.2)
  })

  it('takes a click that trembles for a click', () => {
    expect(isDrag({ x: 10, y: 10 }, { x: 12, y: 13 })).toBe(false)
    expect(isDrag({ x: 10, y: 10 }, { x: 16, y: 10 })).toBe(true)
  })
})
