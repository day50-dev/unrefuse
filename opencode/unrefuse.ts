/**
 * unrefuse for opencode (2.6+ TUI plugin API): when a run ends in a refusal, offer to
 * rerun that user turn on another model.
 *
 * Flow: session.execution.succeeded → newest assistant message (text only, finished) →
 * content-filter stop, or regex + reply-only judge → picker of other providers' models
 * with uncached cost → revert to the user message, switch model, resend its text.
 * The model switch is sticky for the session.
 *
 * Kept free of runtime imports (types are structural) so tests can drive it with fakes;
 * tui.ts wires it into Plugin.define.
 */
import { costLabel, isCandidate, judgePrompt, modelKey, parseJudge, rankFallbacks, isSafetyStop } from '../core/detect.ts'

export const KEEP = 'Keep this answer'
export const AUTO = "Don't ask again this session (retry automatically)"

// ---------- the slice of opencode's TUI context we use ----------

type ModelRef = { id: string; providerID: string }
type Tokens = { input: number; cache: { read: number; write: number } }
type UserMsg = { type: 'user'; id: string; text: string; files?: unknown[] }
type AssistantMsg = {
  type: 'assistant'
  id: string
  model: ModelRef
  content: { type: string; text?: string }[]
  finish?: string
  error?: unknown
  tokens?: Tokens
}
type AnyMsg = UserMsg | AssistantMsg | { type: string; id: string }
type ModelInfo = {
  modelID: string
  providerID: string
  type?: string
  enabled: boolean
  status: string
  cost: { tier?: unknown; input: number }[]
}
type Option<V> = { title: string; value: V; description?: string; category?: string }

export type Ctx = {
  options?: { readonly [key: string]: unknown }
  data: { on: (type: 'session.execution.succeeded' | 'session.execution.failed', fn: (e: { data: { sessionID: string } }) => void) => () => void }
  client: {
    message: { list: (i: { sessionID: string; limit?: number; order?: 'asc' | 'desc' }) => Promise<{ data: AnyMsg[] }> }
    model: { list: () => Promise<{ data: ModelInfo[] }> }
    provider: { list: () => Promise<{ data: { id: string; activation: string }[] }> }
    experimental: { generate: { text: (i: { prompt: string; model?: ModelRef }) => Promise<{ text: string }> } }
    session: {
      revert: {
        stage: (i: { sessionID: string; messageID: string; files?: boolean }) => Promise<unknown>
        commit: (i: { sessionID: string }) => Promise<void>
      }
      switchModel: (i: { sessionID: string; model: ModelRef }) => Promise<void>
      prompt: (i: { sessionID: string; text: string }) => Promise<unknown>
    }
  }
  ui: {
    dialog: { select: <V>(o: { title: string; options: readonly Option<V>[] }) => Promise<V | undefined> }
    toast: { show: (o: { message: string; variant?: 'info' | 'warning' | 'error'; title?: string }) => void }
  }
}

// ---------- pieces ----------

/** Newest assistant message and the user message it answered (list is newest-first). */
export function lastExchange(messages: readonly AnyMsg[]): { user: UserMsg; assistant: AssistantMsg } | undefined {
  const a = messages.findIndex((m) => m.type === 'assistant')
  if (a < 0) return
  const u = messages.findIndex((m, i) => i > a && m.type === 'user')
  if (u < 0) return
  return { assistant: messages[a] as AssistantMsg, user: messages[u] as UserMsg }
}

export const replyText = (m: AssistantMsg) =>
  m.content.flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('\n').trim()

/**
 * Cheap filter. A content-filter stop (opencode's name for Anthropic's `refusal`, OpenAI's
 * `content_filter`, Gemini's SAFETY) always counts, whether it finished the run or failed it;
 * otherwise a plain text-only stop that reads like a refusal.
 */
export function exchangeIsCandidate(m: AssistantMsg): 'filter' | 'text' | undefined {
  if (m.finish === 'content-filter') return 'filter'
  if (m.error !== undefined && isSafetyStop(JSON.stringify(m.error))) return 'filter'
  if (m.finish !== 'stop' || m.content.some((c) => c.type === 'tool')) return
  return isCandidate(replyText(m)) ? 'text' : undefined
}

const basePrice = (m: ModelInfo) => (m.cost.find((c) => !c.tier) ?? m.cost[0])?.input ?? 0

/**
 * Every usable chat model except the one that refused and any already tried for this
 * request: one suggestion per other provider first, then the rest.
 */
export function fallbackModels(
  models: readonly ModelInfo[],
  current: ModelRef,
  disabledProviders: ReadonlySet<string> = new Set(),
  tried: ReadonlySet<string> = new Set(),
): { suggested: ModelInfo[]; rest: ModelInfo[] } {
  const usable = models.filter(
    (m) => m.enabled && m.status !== 'deprecated' && (!m.type || m.type === 'chat') && !disabledProviders.has(m.providerID),
  )
  const priced = usable.map((m) => ({ provider: m.providerID, id: m.modelID, inputPerMillion: basePrice(m), m }))
  const { suggested, rest } = rankFallbacks(priced, { provider: current.providerID, id: current.id }, tried)
  return { suggested: suggested.map((p) => p.m), rest: rest.map((p) => p.m) }
}

// ---------- the handler ----------

export function createHandler(ctx: Ctx, opts: { auto?: boolean } = {}) {
  let auto = !!opts.auto
  const tried = new Map<string, Set<string>>() // session + request text → models tried
  const busy = new Set<string>()

  return async function onRunFinished(sessionID: string): Promise<void> {
    if (busy.has(sessionID)) return
    busy.add(sessionID)
    try {
      const { data } = await ctx.client.message.list({ sessionID, limit: 30, order: 'desc' })
      const ex = lastExchange(data)
      if (!ex) return
      const kind = exchangeIsCandidate(ex.assistant)
      if (!kind) return
      const key = `${sessionID}\0${ex.user.text}`

      if (kind === 'text') {
        // Judge on the model that just answered; it sees only the reply. If the judge
        // can't run, show the picker anyway: it is itself a confirmation, so a false
        // alarm costs one Esc, never a switch.
        const { id, providerID } = ex.assistant.model
        const verdict = await ctx.client.experimental.generate
          .text({ prompt: judgePrompt(replyText(ex.assistant)), model: { id, providerID } })
          .then((r) => parseJudge(r.text))
          .catch(() => true)
        if (!verdict) return
      }

      const seen = tried.get(key) ?? new Set<string>()
      tried.set(key, seen)
      seen.add(modelKey({ provider: ex.assistant.model.providerID, id: ex.assistant.model.id }))

      const [models, providers] = await Promise.all([ctx.client.model.list(), ctx.client.provider.list()])
      const disabled = new Set(providers.data.filter((p) => p.activation === 'disabled').map((p) => p.id))
      const { suggested, rest } = fallbackModels(models.data, ex.assistant.model, disabled, seen)
      if (!suggested.length && !rest.length) {
        ctx.ui.toast.show({
          variant: 'warning',
          message:
            seen.size > 1
              ? `unrefuse: all ${seen.size} configured models declined.`
              : 'unrefuse: looks like a refusal, but no other model is configured.',
        })
        return
      }
      const first = (suggested[0] ?? rest[0])!
      let pick: ModelInfo | undefined
      if (auto) {
        pick = first
      } else {
        const t = ex.assistant.tokens
        const tokens = t ? t.input + t.cache.read + t.cache.write : undefined
        const option = (m: ModelInfo, category: string) => ({
          title: `${m.providerID}/${m.modelID}`,
          value: m as ModelInfo | 'keep' | 'auto',
          category,
          description: costLabel(basePrice(m), tokens).trim() || undefined,
        })
        const choice = await ctx.ui.dialog.select<ModelInfo | 'keep' | 'auto'>({
          title: `${ex.assistant.model.providerID}/${ex.assistant.model.id} ${kind === 'filter' ? 'was stopped by a safety filter' : 'declined'}. Retry elsewhere?`,
          options: [
            { title: KEEP, value: 'keep' },
            { title: AUTO, value: 'auto' },
            ...suggested.map((m) => option(m, 'Suggested')),
            ...rest.map((m) => option(m, m.providerID)),
          ],
        })
        if (choice === 'auto') auto = true
        pick = choice === 'auto' ? first : choice === 'keep' ? undefined : choice
      }
      if (!pick) return
      if (auto) {
        ctx.ui.toast.show({
          variant: 'info',
          message: `unrefuse: ${ex.assistant.model.providerID} declined, retrying on ${pick.providerID}/${pick.modelID}`,
        })
      }

      // Same sequence opencode's own "edit last message" uses: drop the refused turn, then resend.
      await ctx.client.session.revert.stage({ sessionID, messageID: ex.user.id, files: false })
      await ctx.client.session.revert.commit({ sessionID })
      await ctx.client.session.switchModel({ sessionID, model: { id: pick.modelID, providerID: pick.providerID } })
      if (ex.user.files?.length) {
        ctx.ui.toast.show({ variant: 'warning', message: 'unrefuse: attachments were not resent; re-attach them if needed.' })
      }
      await ctx.client.session.prompt({ sessionID, text: ex.user.text })
    } catch (err) {
      ctx.ui.toast.show({ variant: 'error', message: `unrefuse: ${err instanceof Error ? err.message : String(err)}` })
    } finally {
      busy.delete(sessionID)
    }
  }
}

/** setup() body: subscribe, and hand back the unsubscribe as cleanup. */
/** Don't-ask mode: `{ "package": "...", "options": { "auto": true } }` in config, or UNREFUSE_AUTO=1. */
export function autoMode(ctx: Pick<Ctx, 'options'>): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  return ctx.options?.auto === true || !!env?.UNREFUSE_AUTO
}

export function setup(ctx: Ctx) {
  const onRunFinished = createHandler(ctx, { auto: autoMode(ctx) })
  // A safety stop can end the run as a failure, so watch both.
  const offs = (['session.execution.succeeded', 'session.execution.failed'] as const).map((t) =>
    ctx.data.on(t, (e) => void onRunFinished(e.data.sessionID)),
  )
  return () => offs.forEach((off) => off())
}
