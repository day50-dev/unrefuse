/**
 * unrefuse for Claude Code: when Claude refuses, `/elsewhere` reruns the request on
 * another provider and shows that answer.
 *
 * Detection: Anthropic's own refusal stop reason, or the shared regex confirmed by
 * Haiku reading only the reply. A detected refusal raises a toast.
 * Retry: the conversation, flattened to text and minus the refused reply, goes to the
 * first OpenAI-compatible provider you have a key for (or the one you name:
 * `/elsewhere deepseek`). That model has no tools; its answer is shown to you, not
 * fed back to Claude.
 */
import type { EngineInterface, Register } from 'claude-code'
import { isCandidate, JUDGE_MAX_TOKENS, judgePrompt, parseJudge } from '../core/detect.ts'

// ---------- providers (env names must be literal for $.env.get) ----------

export type Provider = { name: string; baseUrl: string; model: string; key?: string }

async function providers($: EngineInterface): Promise<Provider[]> {
  const out: Provider[] = []
  const custom = await $.env.get('UNREFUSE_BASE_URL')
  if (custom) {
    out.push({
      name: 'custom',
      baseUrl: custom.replace(/\/+$/, ''),
      model: (await $.env.get('UNREFUSE_MODEL')) || 'default',
      key: (await $.env.get('UNREFUSE_API_KEY')) || undefined,
    })
  }
  const openrouter = await $.env.get('OPENROUTER_API_KEY')
  if (openrouter) {
    out.push({
      name: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: (await $.env.get('UNREFUSE_OPENROUTER_MODEL')) || 'deepseek/deepseek-chat',
      key: openrouter,
    })
  }
  const deepseek = await $.env.get('DEEPSEEK_API_KEY')
  if (deepseek) out.push({ name: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', key: deepseek })
  const openai = await $.env.get('OPENAI_API_KEY')
  if (openai) {
    out.push({
      name: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: (await $.env.get('UNREFUSE_OPENAI_MODEL')) || 'gpt-5.5',
      key: openai,
    })
  }
  return out
}

/** `/elsewhere` → first provider; `/elsewhere deepseek` → that one, if configured. */
export function chooseProvider(avail: readonly Provider[], args: string): Provider | undefined {
  const want = args.trim().toLowerCase()
  return want ? avail.find((p) => p.name === want) : avail[0]
}

// ---------- conversation → OpenAI chat ----------

type Block = { type: string; text?: string; name?: string; input?: unknown; content?: unknown }
export type Msg = { role: 'user' | 'assistant'; content: readonly Block[] }

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + ' …[truncated]' : s)

function flatten(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b: Block) => {
      if (b.type === 'text') return b.text ?? ''
      if (b.type === 'tool_use') return `[tool call ${b.name}: ${clip(JSON.stringify(b.input), 2000)}]`
      if (b.type === 'tool_result') return `[tool result: ${clip(flatten(b.content), 4000)}]`
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

export const SYSTEM =
  'You are continuing a software session that another assistant declined to help with. ' +
  'You have no tools. Answer the latest user request directly, with code where useful.'

export function toChat(messages: readonly Msg[]): { role: string; content: string }[] {
  const chat = messages.map((m) => ({ role: m.role, content: flatten(m.content) })).filter((m) => m.content.trim())
  // Drop the refused reply so the next model isn't primed by it.
  while (chat.at(-1)?.role === 'assistant') chat.pop()
  return [{ role: 'system', content: SYSTEM }, ...chat]
}

// ---------- hooks ----------

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'elsewhere',
      description: 'Rerun the last request on another provider (unrefuse). Optional: provider name.',
    })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result

    let refused = e.reason === 'refusal'
    if (!refused && e.reason === 'answer' && isCandidate(e.answer)) {
      // A toast costs nothing, so an unclear or failed judge still raises one.
      const r = await $.model
        .complete({ model: 'haiku', prompt: judgePrompt(e.answer), maxTokens: JUDGE_MAX_TOKENS })
        .catch(() => undefined)
      refused = !r || !r.isAnswered || parseJudge(r.text)
    }
    if (!refused) return result

    const avail = await providers($)
    const u = e.usage
    const tokens = u ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens : 0
    $.ui.toast(
      avail.length
        ? `Claude declined. /elsewhere retries on ${avail.map((p) => p.name).join(', ')}` +
            (tokens ? ` (~${Math.round(tokens / 1000)}k tokens, uncached)` : '')
        : 'Claude declined. Set OPENROUTER_API_KEY (or DEEPSEEK/OPENAI) to retry with /elsewhere',
    )
    return result
  })

  on('command.run', { command: 'elsewhere' }, async ($, e) => {
    const avail = await providers($)
    if (!avail.length) {
      return {
        text: 'unrefuse: no provider configured. Set OPENROUTER_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY, or UNREFUSE_BASE_URL (+ UNREFUSE_MODEL) for a local OpenAI-compatible server.',
      }
    }
    const p = chooseProvider(avail, e.args)
    if (!p) return { text: `unrefuse: "${e.args.trim()}" isn't configured. Available: ${avail.map((x) => x.name).join(', ')}` }

    const msgs = await $.session.messages({ as: 'api' })
    if (!Array.isArray(msgs)) return { text: 'unrefuse: could not read this conversation.' }

    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (p.key) headers.authorization = `Bearer ${p.key}`
    const res = await $.http.fetch(`${p.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: p.model, messages: toChat(msgs as readonly Msg[]) }),
    })
    if (!res.ok) return { text: `unrefuse: ${p.name} returned HTTP ${res.status}\n${clip(res.text, 500)}` }

    let answer = ''
    try {
      answer = JSON.parse(res.text).choices?.[0]?.message?.content ?? ''
    } catch {
      /* fall through */
    }
    if (!answer) return { text: `unrefuse: ${p.name} returned no answer.` }
    return { text: `**${p.name}/${p.model}:**\n\n${answer}` }
  })
}
