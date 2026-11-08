/** Completion evidence comes from the session owner, never from epochs or registry absence. */
import { modelRequestKey, type ModelRequestStep } from './model-request.ts'

/** Inspect each session once; synthetic/fork-inherited endings do not prove stream quiescence. */
export async function readCompletedModelRequests(controller: unknown, steps: readonly ModelRequestStep[]): Promise<ReadonlySet<string>> {
  const api = controller as { inspect?: (sessionId: string) => Promise<unknown> } | null | undefined
  const completed = new Set<string>()
  if (typeof api?.inspect !== 'function') return completed
  const sessions = new Map<string, ModelRequestStep[]>()
  for (const step of steps) {
    const requests = sessions.get(step.sessionId) ?? []
    requests.push(step)
    sessions.set(step.sessionId, requests)
  }
  await Promise.allSettled([...sessions].map(async ([sessionId, requests]) => {
    const value = await api.inspect!.call(controller, sessionId) as {
      readonly meta?: { readonly id?: unknown }
      readonly inheritedEventCount?: unknown
      readonly events?: readonly { readonly type?: unknown; readonly seq?: unknown; readonly data?: { readonly turn?: unknown; readonly reason?: { readonly kind?: unknown } } }[]
    } | null
    const inherited = value?.inheritedEventCount
    if (value?.meta?.id !== sessionId || typeof inherited !== 'number' || !Number.isSafeInteger(inherited) || inherited < 0
      || !Array.isArray(value.events) || inherited > value.events.length) return
    const ended = new Set<number>()
    for (const [seq, event] of value.events.entries()) {
      if (seq < inherited || event?.seq !== seq || event.type !== 'turn/end') continue
      const turn = event.data?.turn
      if (typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0
        && ['completed', 'max-tokens', 'error', 'aborted'].includes(String(event.data?.reason?.kind))) ended.add(turn)
    }
    for (const request of requests) if (ended.has(request.turn)) completed.add(modelRequestKey(request))
  }))
  return completed
}
