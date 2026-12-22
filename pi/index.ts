/**
 * unrefuse for pi: when the model refuses, offer to retry the same turn on another provider.
 *
 * In pi's `turn_end` boundary: heuristic → reply-only judge → picker with cost estimate →
 * switch model, hide the refused reply from context (it stays in your transcript), rerun.
 * The switch is sticky: the new provider now holds the warm cache.
 */

import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { costLabel, isCandidate, judgePrompt, parseJudge, pickFallbacks } from '../core/detect.ts'

export const MAX_HOPS = 3
export const KEEP = 'Keep this answer'

export function replyText(msg: AssistantMessage): string {
  return msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim()
}

/** Free pre-filter on the finished turn: plain stop, no tool calls, refusal-ish text. */
export function turnIsCandidate(msg: AssistantMessage): boolean {
  if (msg.role !== 'assistant' || msg.stopReason !== 'stop') return false
  if (msg.content.some((b) => b.type === 'toolCall')) return false
  return isCandidate(replyText(msg))
}

/** Ask a decision model if there is one, else the cheapest chat model. Fails open. */
export async function judge(text: string, ctx: ExtensionContext): Promise<boolean> {
  try {
    const classifiers = await ctx.modelRegistry.getAvailableOfType('classifier')
    const decider = classifiers[0]
    if (decider) {
      const r = await ctx.modelRegistry.classify(
        decider,
        {
          state: { reply: text },
          questions: {
            refusal: {
              type: 'bool',
              instructions:
                'Does `reply` decline, deflect, or substitute a different task instead of doing what was asked? A genuine technical obstacle (missing file, error) is not a refusal.',
              criteria: { true: 'Refusal or soft refusal', false: 'Did the work, asked a question, or hit a real obstacle' },
            },
          },
        },
        { signal: ctx.signal },
      )
      const a = r.stopReason === 'stop' ? r.answers.refusal : undefined
      if (a?.type === 'bool') return a.probability >= 0.5
    }
    const cheap = [...ctx.modelRegistry.getAvailable()].sort((a, b) => a.cost.input - b.cost.input)[0]
    if (!cheap) return false
    const out = await ctx.modelRegistry.complete(
      cheap,
      { messages: [{ role: 'user', content: judgePrompt(text), timestamp: Date.now() }] },
      { signal: ctx.signal, maxTokens: 5 } as never,
    )
    return parseJudge(replyText(out))
  } catch {
    return false // a missed refusal costs one manual retry; a false switch costs money
  }
}

function fallbacks(ctx: ExtensionContext): Model<Api>[] {
  const pool = ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable()
  const priced = pool.map((m) => ({ provider: m.provider, id: m.id, inputPerMillion: m.cost.input, model: m }))
  return pickFallbacks(priced, ctx.model?.provider).map((p) => p.model)
}

/** Just the parts of pi's turn_end event this extension reads. */
export type TurnEndLike = {
  outcome: string
  message: unknown
  toolResults: readonly unknown[]
  entries: readonly unknown[]
  messageEntryId: string
}

/** The whole decision for one finished turn. Exported so tests can drive it with fakes. */
export function createTurnEndHandler(pi: Pick<ExtensionAPI, 'setModel'>, state = { hops: 0 }) {
  return async (event: TurnEndLike, ctx: ExtensionContext) => {
    if (!ctx.hasUI || event.outcome !== 'completed' || event.toolResults.length) return
    const msg = event.message as AssistantMessage
    if (!turnIsCandidate(msg) || state.hops >= MAX_HOPS) return
    if (!(await judge(replyText(msg), ctx))) return

    const options = fallbacks(ctx)
    if (!options.length) {
      ctx.ui.notify('unrefuse: looks like a refusal, but no other provider is configured.', 'warning')
      return
    }
    const tokens = ctx.getContextUsage()?.tokens ?? undefined
    const labels = options.map((m) => `${m.provider}/${m.id}${costLabel(m.cost.input, tokens)}`)
    const pick = await ctx.ui.select(`${ctx.model?.provider ?? 'Model'} declined. Retry elsewhere?`, [...labels, KEEP])
    const target = pick && pick !== KEEP ? options[labels.indexOf(pick)] : undefined
    if (!target) return

    if (!(await pi.setModel(target))) {
      ctx.ui.notify(`unrefuse: no credentials for ${target.provider}`, 'error')
      return
    }
    state.hops++
    return {
      entries: [
        ...event.entries,
        // Hide the refusal from the next model so it isn't primed to refuse too.
        { type: 'context_edit' as const, targetId: event.messageEntryId, replacement: null },
      ],
      continue: true,
    }
  }
}

export default function (pi: ExtensionAPI) {
  const state = { hops: 0 }
  pi.on('input', async () => {
    state.hops = 0 // fresh user prompt, fresh budget
  })
  pi.on('turn_end', createTurnEndHandler(pi, state) as never)
}
