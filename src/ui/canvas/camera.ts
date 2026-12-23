import type { Point } from '../../core/model/types'

/** The map's view: `scale(zoom) translate(x, y)`, from the top left. */
export type Camera = { readonly x: number; readonly y: number; readonly zoom: number }

const MIN_ZOOM = 0.2
const MAX_ZOOM = 2.5

/** Zooms while keeping what is under `at`, a point of the screen, in place. */
export function zoomedAt(camera: Camera, factor: number, at: Point): Camera {
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, camera.zoom * factor))
  return {
    zoom,
    x: camera.x + at.x / zoom - at.x / camera.zoom,
    y: camera.y + at.y / zoom - at.y / camera.zoom,
  }
}

/** A finger, or a click, is never perfectly still. */
const DRAG_THRESHOLD = 5

/** Whether the pointer has gone far enough to mean moving rather than opening. */
export function isDrag(from: Point, to: Point): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) >= DRAG_THRESHOLD
}
