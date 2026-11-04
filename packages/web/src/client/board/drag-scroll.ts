/** Pointer-controlled autoscroll for the board and the lane under the cursor. */
export function edgeDelta(position: number, start: number, end: number, elapsed: number): number {
  const edge = Math.min(40, (end - start) / 4)
  if (edge <= 0) return 0
  const pressure = position < start + edge ? -Math.min(1, (start + edge - position) / edge)
    : position > end - edge ? Math.min(1, (position - end + edge) / edge) : 0
  return pressure * 600 * Math.min(32, Math.max(0, elapsed)) / 1000
}

export function createDragScroll(root: HTMLElement, onScroll: (body: HTMLElement | undefined, y: number) => void) {
  const doc = root.ownerDocument
  let point: { x: number; y: number } | undefined
  let frame: number | undefined, last: number | undefined
  const stop = (): void => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined; last = undefined; point = undefined
  }
  const bodyAt = (x: number, y: number): HTMLElement | undefined => {
    const body = doc.elementFromPoint(x, y)?.closest<HTMLElement>('.mw-lane-body')
    return body && root.contains(body) ? body : undefined
  }
  const tick = (time: number): void => {
    frame = undefined
    if (!point) return
    const elapsed = last === undefined ? 16 : time - last
    last = time
    const bounds = root.getBoundingClientRect()
    const x = root.scrollLeft, y = root.scrollTop
    root.scrollBy({ left: root.scrollWidth > root.clientWidth ? edgeDelta(point.x, bounds.left, bounds.right, elapsed) : 0,
      top: root.scrollHeight > root.clientHeight ? edgeDelta(point.y, bounds.top, bounds.bottom, elapsed) : 0, behavior: 'instant' })
    const body = bodyAt(point.x, point.y)
    const oldTop = body?.scrollTop
    if (body && body.scrollHeight > body.clientHeight) {
      const box = body.getBoundingClientRect()
      body.scrollBy({ top: edgeDelta(point.y, Math.max(box.top, bounds.top), Math.min(box.bottom, bounds.bottom), elapsed), behavior: 'instant' })
    }
    if (root.scrollLeft !== x || root.scrollTop !== y || body?.scrollTop !== oldTop) {
      onScroll(bodyAt(point.x, point.y), point.y)
      frame = requestAnimationFrame(tick)
    }
  }
  const over = (event: DragEvent): void => {
    const bounds = root.getBoundingClientRect()
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) { stop(); return }
    point = { x: event.clientX, y: event.clientY }
    if (frame === undefined) frame = requestAnimationFrame(tick)
  }
  doc.addEventListener('dragover', over)
  doc.addEventListener('drop', stop)
  doc.addEventListener('dragend', stop)
  doc.defaultView?.addEventListener('blur', stop)
  return { dispose(): void {
    stop()
    doc.removeEventListener('dragover', over)
    doc.removeEventListener('drop', stop)
    doc.removeEventListener('dragend', stop)
    doc.defaultView?.removeEventListener('blur', stop)
  } }
}
