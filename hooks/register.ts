/**
 * unrefuse for Claude Code: when Claude refuses, retry the request on another provider.
 *
 * Detection: Anthropic's own refusal stop reason, or the shared regex confirmed by
 * Haiku reading only the reply.
 * Retry: the conversation, flattened to text and minus the refused reply, goes to the
 * next OpenAI-compatible provider you have a key for that hasn't been tried for this
 * request. If that one refuses too, the next `/elsewhere` moves on, until one answers
 * or every provider has declined. `/elsewhere deepseek` or
 * `/elsewhere openrouter/qwen/qwen3-coder` picks a provider (and model) directly.
 * The other model has no tools; its answer is shown to you, not fed back to Claude.
 *
 * Don't-ask mode (`UNREFUSE_AUTO=1`, or `/elsewhere auto` for this session): a refusal
 * runs the retries by itself, moving down the list until one answers.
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

/**
 * Parse `/elsewhere` arguments against the configured providers. Empty → the first
 * untried one; `deepseek` → that provider; `openrouter/qwen/qwen3-coder` → that
 * provider with that model. Returns the providers to try, in order.
 */
export function chooseProviders(avail: readonly Provider[], args: string, tried: ReadonlySet<string>): Provider[] | string {
  const want = args.trim().split(/\s+/)[0] ?? ''
  if (!want) return avail.filter((p) => !tried.has(p.name))
  const slash = want.indexOf('/')
  const name = (slash < 0 ? want : want.slice(0, slash)).toLowerCase()
  const model = slash < 0 ? undefined : want.slice(slash + 1)
  const p = avail.find((x) => x.name === name)
  if (!p) return `"${name}" isn't configured. Available: ${avail.map((x) => x.name).join(', ') || 'none'}`
  return [model ? { ...p, model } : p]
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

// ---------- retrying ----------

export type State = { tried: Set<string>; auto: boolean }

/** Regex first, then Haiku on the reply alone. An unclear or failed judge counts as a refusal. */
async function refused($: EngineInterface, text: string): Promise<boolean> {
  if (!isCandidate(text)) return false
  const r = await $.model
    .complete({ model: 'haiku', prompt: judgePrompt(text), maxTokens: JUDGE_MAX_TOKENS })
    .catch(() => undefined)
  return !r || !r.isAnswered || parseJudge(r.text)
}

async function ask($: EngineInterface, p: Provider, chat: ReturnType<typeof toChat>): Promise<string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (p.key) headers.authorization = `Bearer ${p.key}`
  const res = await $.http.fetch(`${p.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: p.model, messages: chat }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${clip(res.text, 300)}`)
  let answer = ''
  try {
    answer = JSON.parse(res.text).choices?.[0]?.message?.content ?? ''
  } catch {
    /* fall through */
  }
  if (!answer) throw new Error('no answer')
  return answer
}

/**
 * Try providers in order. Stops at the first real answer. A refusal or error moves on
 * only when `keepGoing` (don't-ask mode); otherwise it reports and waits for the next
 * `/elsewhere`. Returns the text to show.
 */
export async function elsewhere($: EngineInterface, state: State, args: string, keepGoing: boolean): Promise<string> {
  const avail = await providers($)
  if (!avail.length) {
    return 'No provider configured. Set OPENROUTER_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY, or UNREFUSE_BASE_URL (+ UNREFUSE_MODEL) for a local OpenAI-compatible server.'
  }
  const queue = chooseProviders(avail, args, state.tried)
  if (typeof queue === 'string') return queue
  if (!queue.length) return `Every configured provider (${avail.map((p) => p.name).join(', ')}) has declined this one.`

  const msgs = await $.session.messages({ as: 'api' })
  if (!Array.isArray(msgs)) return 'Could not read this conversation.'
  const chat = toChat(msgs as readonly Msg[])

  const notes: string[] = []
  for (const p of queue) {
    state.tried.add(p.name)
    let answer: string
    try {
      answer = await ask($, p, chat)
    } catch (err) {
      notes.push(`${p.name}/${p.model} failed: ${err instanceof Error ? err.message : String(err)}`)
      if (keepGoing) continue
      break
    }
    if (await refused($, answer)) {
      notes.push(`${p.name}/${p.model} declined too.`)
      if (keepGoing) continue
      break
    }
    state.tried.clear()
    return [...notes, `**${p.name}/${p.model}:**\n\n${answer}`].join(' ')
  }
  const next = avail.find((p) => !state.tried.has(p.name))
  notes.push(next ? `Run /elsewhere to try ${next.name}.` : 'Every configured provider has declined this one.')
  return notes.join(' ')
}

// ---------- hooks ----------

export const register: Register = (on) => {
  const state: State = { tried: new Set(), auto: false }

  on('session.start', async ($, e, next) => {
    state.auto = !!(await $.env.get('UNREFUSE_AUTO'))
    await $.command.register({
      name: 'elsewhere',
      description: 'Retry the last request on another provider (unrefuse). Args: [provider[/model]] | auto | ask',
    })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || e.reason === 'aborted' || e.reason === 'error') return result

    const declined = e.reason === 'refusal' || (e.reason === 'answer' && (await refused($, e.answer)))
    if (!declined) {
      state.tried.clear() // the request got answered; the next refusal starts fresh
      return result
    }
    state.tried.clear()
    // Claude Code only reports a refusal here once its own fallback (Opus 5.6 → 5.5) is
    // off the table: declined, or the fallback refused too. Name the safeguard if the API did.
    const category = e.reason === 'refusal' ? e.refusal.category : null
    const what = e.reason === 'refusal' ? `Claude's safeguards stopped this${category ? ` (${category})` : ''}.` : 'Claude declined.'

    if (state.auto) {
      $.ui.toast(`${what} unrefuse is retrying elsewhere…`)
      // Run it as the /elsewhere command, so its answer renders like command output
      // (multi-line, markdown) rather than as the single line a turn note gets.
      await $.command.run({ command: 'elsewhere', args: '' })
      return result
    }

    const avail = await providers($)
    const u = e.usage
    const tokens = u ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens : 0
    $.ui.toast(
      avail.length
        ? `${what} /elsewhere retries on ${avail.map((p) => p.name).join(', ')}` +
            (tokens ? ` (~${Math.round(tokens / 1000)}k tokens, uncached)` : '')
        : `${what} Set OPENROUTER_API_KEY (or DEEPSEEK/OPENAI) to retry with /elsewhere`,
    )
    return result
  })

  on('command.run', { command: 'elsewhere' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'auto' || arg === 'ask') {
      state.auto = arg === 'auto'
      return {
        text: state.auto
          ? "Don't-ask mode on for this session. Refusals retry elsewhere automatically."
          : 'Back to asking first.',
      }
    }
    return { text: await elsewhere($, state, e.args, state.auto) }
  })
}
