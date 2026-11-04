import assert from 'node:assert/strict'
import test from 'node:test'
import { createDragScroll, edgeDelta } from '../packages/web/src/client/board/drag-scroll.ts'

test('drag edge scrolling is proportional, bounded and stationary away from the edges', () => {
  assert.equal(edgeDelta(100, 0, 200, 16), 0)
  assert.ok(edgeDelta(2, 0, 200, 16) < 0)
  assert.ok(edgeDelta(198, 0, 200, 16) > 0)
  assert.ok(Math.abs(edgeDelta(0, 0, 200, 100)) <= 20, 'a delayed frame cannot jump the viewport')
})

test('drag scrolling updates the gap and stops at drop, outside the board and on disposal', () => {
  const savedRaf = globalThis.requestAnimationFrame, savedCancel = globalThis.cancelAnimationFrame
  const frames = new Map(), handlers = new Map()
  let id = 0, changes = 0, hit = true
  globalThis.requestAnimationFrame = callback => { frames.set(++id, callback); return id }
  globalThis.cancelAnimationFrame = id => frames.delete(id)
  const body = {
    scrollTop: 0, scrollHeight: 2000, clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
    scrollBy({ top }) { this.scrollTop = Math.max(0, Math.min(1400, this.scrollTop + top)) },
  }
  const doc = {
    addEventListener: (name, fn) => handlers.set(name, fn),
    removeEventListener: name => handlers.delete(name),
    elementFromPoint: () => hit ? { closest: () => body } : null,
  }
  const root = {
    ownerDocument: doc, scrollLeft: 0, scrollTop: 0, scrollWidth: 600, clientWidth: 200, scrollHeight: 600, clientHeight: 600,
    contains: node => node === body,
    getBoundingClientRect: () => ({ left: 0, right: 200, top: 0, bottom: 600 }),
    scrollBy({ left = 0, top = 0 }) { this.scrollLeft = Math.max(0, Math.min(400, this.scrollLeft + left)); this.scrollTop += top },
  }
  const draw = time => { const entries = [...frames]; frames.clear(); for (const [, callback] of entries) callback(time) }
  const scroll = createDragScroll(root, () => changes++)
  try {
    handlers.get('dragover')({ clientX: 198, clientY: 598 })
    draw(0)
    assert.ok(root.scrollLeft > 0 && body.scrollTop > 0)
    assert.equal(changes, 1)
    handlers.get('drop')()
    assert.equal(frames.size, 0)
    handlers.get('dragover')({ clientX: 198, clientY: 598 })
    draw(16)
    handlers.get('dragover')({ clientX: 300, clientY: 598 })
    assert.equal(frames.size, 0, 'leaving the board cancels the frame')
    hit = false
    scroll.dispose()
    assert.equal(handlers.size, 0)
  } finally {
    scroll.dispose()
    if (savedRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = savedRaf
    if (savedCancel === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = savedCancel
  }
})
