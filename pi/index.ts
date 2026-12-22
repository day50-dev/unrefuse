/**
 * unrefuse for pi: when the model refuses, offer to retry the same turn on another provider.
 *
 * In pi's `turn_end` boundary: heuristic → reply-only judge → picker with cost estimate →
 * switch model, hide the refused reply from context (it stays in your transcript), rerun.
 * Provider safety stops (reported by pi as errors) skip the judge and rerun at settle time.
 * The switch is sticky: the new provider now holds the warm cache.
 */

import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { costLabel, isCandidate, isSafetyStop, JUDGE_MAX_TOKENS, judgePrompt, modelKey, parseJudge, rankFallbacks } from '../core/detect.ts'

export const KEEP = 'Keep this answer'
export const AUTO = "Don't ask again this session (retry automatically)"

export function replyText(msg: AssistantMessage): string {
  return msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim()
}

/**
 * A provider safety stop (Anthropic `refusal`, OpenAI `content_filter`, Gemini SAFETY).
 * pi reports these as errors; the partial text before the cut can look helpful, so the
 * stop alone decides and the judge is skipped.
 */
export function turnIsSafetyStop(msg: AssistantMessage): boolean {
  return msg.role === 'assistant' && msg.stopReason === 'error' && isSafetyStop(msg.errorMessage)
}

/** Free pre-filter on the finished turn: plain stop, no tool calls, refusal-ish text. */
export function turnIsCandidate(msg: AssistantMessage): boolean {
  if (msg.role !== 'assistant' || msg.stopReason !== 'stop') return false
  if (msg.content.some((b) => b.type === 'toolCall')) return false
  return isCandidate(replyText(msg))
}

/**
 * Ask the model that just answered (it sees only the reply, never the request). If the
 * judge can't run or answers unclearly, say "refusal": the picker that follows is itself
 * a confirmation, so a false alarm costs one Esc.
 */
export async function judge(text: string, ctx: ExtensionContext): Promise<boolean> {
  const model = ctx.model
  if (!model) return true
  try {
    const out = await ctx.modelRegistry.complete(
      model,
      { messages: [{ role: 'user', content: judgePrompt(text), timestamp: Date.now() }] },
      { signal: ctx.signal, maxTokens: JUDGE_MAX_TOKENS } as never,
    )
    if (out.stopReason === 'error' || out.stopReason === 'aborted') return true
    return parseJudge(replyText(out))
  } catch {
    return true
  }
}

function fallbacks(ctx: ExtensionContext, tried: ReadonlySet<string>): Model<Api>[] {
  const pool = ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable()
  const priced = pool.map((m) => ({ provider: m.provider, id: m.id, inputPerMillion: m.cost.input, model: m }))
  const { suggested, rest } = rankFallbacks(priced, ctx.model, tried)
  return [...suggested, ...rest].map((p) => p.model)
}

/** Just the parts of pi's turn_end event this extension reads. */
export type TurnEndLike = {
  outcome: string
  message: unknown
  toolResults: readonly unknown[]
  entries: readonly unknown[]
  messageEntryId: string
}

/**
 * Models already tried for the current user prompt (the refusing ones included), don't-ask
 * mode, and whether a safety-stopped turn is waiting to be rerun at settle time.
 */
export type RetryState = { tried: Set<string>; auto?: boolean; rerun?: boolean }

/** The whole decision for one finished turn. Exported so tests can drive it with fakes. */
export function createTurnEndHandler(pi: Pick<ExtensionAPI, 'setModel'>, state: RetryState = { tried: new Set() }) {
  return async (event: TurnEndLike, ctx: ExtensionContext) => {
    if (!ctx.hasUI || event.outcome === 'aborted' || event.toolResults.length) return
    const msg = event.message as AssistantMessage
    const stopped = turnIsSafetyStop(msg)
    if (!stopped) {
      if (event.outcome !== 'completed' || !turnIsCandidate(msg)) return
      if (!(await judge(replyText(msg), ctx))) return
    }
    if (ctx.model) state.tried.add(modelKey(ctx.model))

    const options = fallbacks(ctx, state.tried)
    if (!options.length) {
      ctx.ui.notify(
        state.tried.size > 1
          ? `unrefuse: all ${state.tried.size} configured models declined.`
          : 'unrefuse: looks like a refusal, but no other model is configured.',
        'warning',
      )
      return
    }
    let target: Model<Api> | undefined
    if (state.auto) {
      target = options[0]
    } else {
      const tokens = ctx.getContextUsage()?.tokens ?? undefined
      const labels = options.map((m) => `${m.provider}/${m.id}${costLabel(m.cost.input, tokens)}`)
      const who = ctx.model ? modelKey(ctx.model) : 'Model'
      const pick = await ctx.ui.select(`${who} ${stopped ? 'was stopped by a safety filter' : 'declined'}. Retry elsewhere?`, [KEEP, AUTO, ...labels])
      if (pick === AUTO) {
        state.auto = true
        target = options[0]
      } else {
        target = pick && pick !== KEEP ? options[labels.indexOf(pick)] : undefined
      }
    }
    if (!target) return
    if (state.auto) ctx.ui.notify(`unrefuse: ${ctx.model?.provider ?? 'model'} declined, retrying on ${modelKey(target)}`, 'info')

    if (!(await pi.setModel(target))) {
      ctx.ui.notify(`unrefuse: no credentials for ${target.provider}`, 'error')
      return
    }
    // pi ends the run after an errored turn whatever turn_end says, so a safety stop is
    // rerun from agent_before_settle instead (see createBeforeSettleHandler).
    if (stopped) state.rerun = true
    return {
      entries: [
        ...event.entries,
        // Hide the refusal from the next model so it isn't primed to refuse too.
        { type: 'context_edit' as const, targetId: event.messageEntryId, replacement: null },
      ],
      continue: !stopped,
    }
  }
}

/** Rerun a safety-stopped turn on the model turn_end switched to. */
export function createBeforeSettleHandler(state: RetryState) {
  return async () => {
    if (!state.rerun) return
    state.rerun = false
    return { continue: true }
  }
}

export default function (pi: ExtensionAPI) {
  const state: RetryState = { tried: new Set(), auto: !!process.env.UNREFUSE_AUTO }
  pi.on('input', async () => {
    state.tried = new Set() // fresh user prompt: every model gets a fresh chance
  })
  pi.on('turn_end', createTurnEndHandler(pi, state) as never)
  pi.on('agent_before_settle', createBeforeSettleHandler(state))
}
