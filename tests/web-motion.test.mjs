import assert from 'node:assert/strict'
import test from 'node:test'
import { createBoardMotion } from '../packages/web/src/client/board/motion.ts'

function scene(count = 3) {
  let reads = 0
  const positions = Array.from({ length: count }, (_, i) => i * 100)
  const calls = [], listeners = new Map()
  const cards = positions.map((_, i) => ({
    isConnected: true,
    getAttribute: () => `T-${i}`,
    getBoundingClientRect: () => { reads++; return { left: 0, right: 180, top: positions[i], bottom: positions[i] + 90, width: 180, height: 90 } },
    closest: () => ({ getAttribute: () => 'ready' }),
    animate: (frames, options) => {
      const animation = { cancelled: false, cancel() { this.cancelled = true } }
      calls.push({ id: i, frames, options, animation })
      return animation
    },
  }))
  const body = { scrollTop: 0, querySelectorAll: () => cards, getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: 180 }) }
  const root = {
    clientWidth: 200, clientHeight: 600, scrollLeft: 0, scrollTop: 0,
    querySelectorAll: () => [body],
    getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: 200 }),
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: name => listeners.delete(name),
  }
  return { root, body, cards, positions, calls, listeners, reads: () => reads }
}
const receipt = (motion = true) => ({ kind: 'moved', taskId: 'T-0', code: 'ready', at: Date.now(), motion })

test('layout motion waits for an own confirmed pointer move and never replays its receipt', () => {
  const s = scene(), motion = createBoardMotion(s.root)
  motion.update(undefined)
  s.positions[0] = 100; s.positions[1] = 0
  s.cards.splice(0, 2, s.cards[1], s.cards[0])
  motion.update(undefined)
  assert.equal(s.calls.length, 0, 'background changes do not animate')
  const answer = receipt()
  motion.update(answer)
  assert.ok(s.calls.length > 0)
  assert.ok(s.calls.every(call => call.options.duration === 190 && Object.keys(call.frames[0]).join() === 'transform'))
  const count = s.calls.length
  motion.update(answer)
  assert.equal(s.calls.length, count, 'one receipt is consumed once')
  motion.dispose()
  assert.ok(s.calls.every(call => call.animation.cancelled))
})

test('keyboard, refusal, resized and scrolled layouts do not get positional motion', () => {
  for (const kind of ['keyboard', 'refused', 'resize', 'scroll']) {
    const s = scene(), motion = createBoardMotion(s.root)
    motion.update(undefined)
    s.positions[0] = 100; s.positions[1] = 0; s.cards.splice(0, 2, s.cards[1], s.cards[0])
    if (kind === 'resize') s.root.clientWidth++
    if (kind === 'scroll') s.body.scrollTop++
    motion.update(kind === 'refused' ? { ...receipt(), kind: 'refused' } : receipt(kind !== 'keyboard'))
    assert.equal(s.calls.length, 0, kind)
    motion.dispose()
  }
})

test('layout reads stay bounded on a 2000-card column scrolled near its end', () => {
  const s = scene(2000)
  for (let i = 0; i < s.positions.length; i++) s.positions[i] -= 199_000
  s.body.scrollTop = 199_000
  const motion = createBoardMotion(s.root)
  motion.update(undefined)
  assert.ok(s.reads() < 80, `measured ${s.reads()} cards instead of all2000`)
  motion.dispose()
})

test('reduced motion suppresses translation and removes its listener on dispose', () => {
  const original = globalThis.matchMedia
  const media = { matches: true, addEventListener() {}, removeEventListener() {} }
  globalThis.matchMedia = () => media
  try {
    const s = scene(), motion = createBoardMotion(s.root)
    motion.update(undefined)
    s.positions[0] = 100; s.positions[1] = 0; s.cards.splice(0, 2, s.cards[1], s.cards[0])
    motion.update(receipt())
    assert.equal(s.calls.length, 0)
    motion.dispose()
    assert.equal(s.listeners.size, 0)
  } finally {
    if (original === undefined) delete globalThis.matchMedia
    else globalThis.matchMedia = original
  }
})
