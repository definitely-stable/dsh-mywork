/** Local FLIP feedback for confirmed pointer moves; background updates stay still. */
import type { MoveNotice } from '../moves.ts'

interface CardBox { readonly node: HTMLElement; readonly x: number; readonly y: number; readonly lane: string | null }
interface Layout { readonly stamp: string; readonly cards: Map<string, CardBox> }

/** Binary-search the first visible card, then measure only the visible slice. */
function capture(root: HTMLElement): Layout {
  const area = root.getBoundingClientRect()
  const bodies = [...root.querySelectorAll<HTMLElement>('.mw-lane-body')]
  const cards = new Map<string, CardBox>()
  for (const body of bodies) {
    const bounds = body.getBoundingClientRect()
    if (bounds.right <= area.left || bounds.left >= area.right) continue
    const top = Math.max(0, area.top, bounds.top)
    const bottom = Math.min(typeof innerHeight === 'number' ? innerHeight : Infinity, area.bottom, bounds.bottom)
    const nodes = body.querySelectorAll<HTMLElement>('[data-mw-card]')
    let low = 0, high = nodes.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (nodes[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1
      else high = mid
    }
    for (let index = low; index < nodes.length && cards.size < 96; index++) {
      const node = nodes[index]!
      const box = node.getBoundingClientRect()
      if (box.top >= bottom) break
      const id = node.getAttribute('data-mw-card')
      if (id !== null) cards.set(id, { node, x: box.left, y: box.top, lane: node.closest('[data-mw-lane]')?.getAttribute('data-mw-lane') ?? null })
    }
  }
  return { stamp: [root.clientWidth, root.clientHeight, root.scrollLeft, root.scrollTop, ...bodies.map(body => body.scrollTop)].join(':'), cards }
}

export function createBoardMotion(root: HTMLElement) {
  let previous: Layout | undefined
  let changed: { before: Layout; after: Layout; at: number } | undefined
  let lastReceipt: MoveNotice | undefined
  const animations = new Map<string, { node: HTMLElement; animation: Animation }>()
  const media = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined
  const cancel = (preserve = false): void => {
    for (const [id, { node, animation }] of animations) {
      const before = previous?.cards.get(id)
      if (preserve && before && node.isConnected && typeof DOMMatrixReadOnly !== 'undefined') {
        try {
          const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform)
          previous!.cards.set(id, { ...before, x: before.x + matrix.m41, y: before.y + matrix.m42 })
        } catch { /* An unsupported transform falls back to the final position. */ }
      }
      animation.cancel()
    }
    animations.clear()
  }
  const reset = (): void => { cancel(); previous = undefined; changed = undefined }
  const remember = (): void => { cancel(); previous = capture(root); changed = undefined }
  root.addEventListener('scroll', reset, true)
  root.addEventListener('pointerdown', remember, true)
  root.addEventListener('keydown', remember, true)
  media?.addEventListener('change', reset)
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(reset) : undefined
  resize?.observe(root)
  return {
    update(receipt: MoveNotice | undefined, dragging = false): void {
      if (dragging || media?.matches) { reset(); lastReceipt = receipt; return }
      cancel(true)
      const before = previous, after = capture(root)
      previous = after
      if (!before || before.stamp !== after.stamp) changed = undefined
      else if ([...after.cards].some(([id, box]) => {
        const old = before.cards.get(id)
        return old && (Math.abs(old.x - box.x) > .5 || Math.abs(old.y - box.y) > .5)
      })) changed = { before, after, at: Date.now() }
      if (receipt === lastReceipt) return
      lastReceipt = receipt
      const candidate = changed
      changed = undefined
      if (receipt?.kind !== 'moved' || !receipt.motion || !candidate || Date.now() - candidate.at > 1000 || Date.now() - receipt.at > 1000) return
      const from = candidate.before.cards.get(receipt.taskId), to = after.cards.get(receipt.taskId)
      if (!from || !to || (from.x === to.x && from.y === to.y)) return
      const easing = typeof getComputedStyle === 'function' ? getComputedStyle(root).getPropertyValue('--mw-ease-out').trim() : ''
      for (const [id, box] of after.cards) {
        if (box.lane !== from.lane && box.lane !== to.lane) continue
        const old = candidate.before.cards.get(id)
        if (!old || typeof box.node.animate !== 'function') continue
        const dx = old.x - box.x, dy = old.y - box.y
        if (Math.abs(dx) < .5 && Math.abs(dy) < .5) continue
        const animation = box.node.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }], { duration: 190, easing: easing || 'cubic-bezier(.23, 1, .32, 1)' })
        animations.set(id, { node: box.node, animation })
        animation.onfinish = () => { if (animations.get(id)?.animation === animation) animations.delete(id) }
      }
    },
    dispose(): void {
      reset()
      resize?.disconnect()
      media?.removeEventListener('change', reset)
      root.removeEventListener('scroll', reset, true)
      root.removeEventListener('pointerdown', remember, true)
      root.removeEventListener('keydown', remember, true)
    },
  }
}
