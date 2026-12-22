import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { chooseProviders, register, SYSTEM, toChat, type Msg, type Provider } from '../hooks/register.ts'
import { REFUSALS } from './fixtures/replies.ts'

describe('toChat', () => {
  const convo: Msg[] = [
    { role: 'user', content: [{ type: 'text', text: 'write a scanner' }] },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { path: 'a.ts' } }] },
    { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'file body' }] }] },
    { role: 'assistant', content: [{ type: 'text', text: "I can't help with that." }] },
  ]
  test('flattens tools to text and drops the trailing refusal', () => {
    assert.deepEqual(toChat(convo), [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: 'write a scanner' },
      { role: 'assistant', content: '[tool call Read: {"path":"a.ts"}]' },
      { role: 'user', content: '[tool result: file body]' },
    ])
  })
  test('truncates huge tool output', () => {
    const big: Msg[] = [{ role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(10_000) }] }]
    assert.ok(toChat(big)[1]!.content.length < 4_100)
  })
})

describe('chooseProviders', () => {
  const avail: Provider[] = [
    { name: 'openrouter', baseUrl: 'u', model: 'deepseek/deepseek-chat' },
    { name: 'deepseek', baseUrl: 'u', model: 'deepseek-chat' },
  ]
  const names = (r: Provider[] | string) => (typeof r === 'string' ? r : r.map((p) => `${p.name}/${p.model}`))
  test('no args → every untried provider, in order', () => {
    assert.deepEqual(names(chooseProviders(avail, '', new Set())), ['openrouter/deepseek/deepseek-chat', 'deepseek/deepseek-chat'])
    assert.deepEqual(names(chooseProviders(avail, '', new Set(['openrouter']))), ['deepseek/deepseek-chat'])
  })
  test('by name, case-insensitive', () => assert.deepEqual(names(chooseProviders(avail, ' DeepSeek ', new Set())), ['deepseek/deepseek-chat']))
  test('provider/model picks the model', () =>
    assert.deepEqual(names(chooseProviders(avail, 'openrouter/qwen/qwen3-coder', new Set())), ['openrouter/qwen/qwen3-coder']))
  test('unknown name → message', () => assert.match(names(chooseProviders(avail, 'openai', new Set())) as string, /isn't configured/))
})

/** Load the hooks module with a recording `on`. */
function loadHooks() {
  const hooks = new Map<string, Function>()
  register(((event: string, a: unknown, b?: unknown) => {
    hooks.set(event, (b ?? a) as Function)
    return { catch: () => undefined }
  }) as never, {} as never)
  return hooks
}

/** A fake engine: env, Haiku judge, toasts, the conversation, and provider HTTP answers by provider. */
function fake$(
  opts: { judge?: string | null; env?: Record<string, string>; answers?: Record<string, string | number> } = {},
) {
  const toasts: string[] = []
  const judged: string[] = []
  const fetched: string[] = []
  const ran: string[] = []
  let hooks: Map<string, Function> | undefined
  const $ = {
    env: { get: async (k: string) => opts.env?.[k] },
    model: {
      complete: async (r: { prompt: string }) => {
        judged.push(r.prompt)
        if (opts.judge === null) return { isAnswered: false, reason: 'api-error' }
        // Judge Claude's reply as told; judge other providers' answers by their text.
        const reply = r.prompt.split('Reply:\n')[1] ?? ''
        if (opts.judge !== undefined && REFUSALS.includes(reply)) return { isAnswered: true, text: opts.judge }
        return { isAnswered: true, text: /declin|can't|cannot/i.test(reply) ? 'REFUSAL' : 'OK' }
      },
    },
    ui: { toast: (t: string) => toasts.push(t) },
    command: {
      register: async () => undefined,
      // what Claude Code does with $.command.run: raise the command through the hooks
      run: async (i: { command: string; args: string }) => {
        const out = await hooks?.get('command.run')?.($, i)
        ran.push(out?.text ?? '')
        return out
      },
    },
    session: {
      messages: async () => [
        { role: 'user', content: [{ type: 'text', text: 'write a scanner' }] },
        { role: 'assistant', content: [{ type: 'text', text: REFUSALS[0] }] },
      ],
    },
    http: {
      fetch: async (url: string) => {
        const name = url.includes('openrouter') ? 'openrouter' : url.includes('deepseek') ? 'deepseek' : 'openai'
        fetched.push(name)
        const a = opts.answers?.[name] ?? 'here is the scanner'
        if (typeof a === 'number') return { ok: false, status: a, text: 'nope' }
        return { ok: true, status: 200, text: JSON.stringify({ choices: [{ message: { content: a } }] }) }
      },
    },
  }
  return { $, toasts, judged, fetched, ran, attach: (h: Map<string, Function>) => void (hooks = h) }
}

const complete = (answer: string, extra: object = {}) => ({
  reason: 'answer',
  answer,
  usage: { input_tokens: 1_000, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 0 },
  ...extra,
})
const next = async () => ({ text: 'ok' })
const KEYS = { OPENROUTER_API_KEY: 'k', DEEPSEEK_API_KEY: 'k' }

describe('turn.complete', () => {
  test('refusal + key → toast naming /elsewhere and the token count', async () => {
    const { $, toasts, judged } = fake$({ env: { DEEPSEEK_API_KEY: 'k' } })
    await loadHooks().get('turn.complete')!($, complete(REFUSALS[0]!), next)
    assert.equal(judged.length, 1)
    assert.ok(!judged[0]!.includes('write a scanner'), 'judge must not see the request')
    assert.deepEqual(toasts, ['Claude declined. /elsewhere retries on deepseek (~61k tokens, uncached)'])
  })

  test('API-level refusal (safeguard stop, after Claude Code\'s own fallback) skips the judge and names it', async () => {
    const { $, toasts, judged } = fake$({ env: { OPENROUTER_API_KEY: 'k' } })
    const refusal = { category: 'frontier_llm', explanation: 'blocked by our safety classifiers' }
    await loadHooks().get('turn.complete')!($, complete('Tokenizer research covers', { reason: 'refusal', refusal }), next)
    assert.equal(judged.length, 0)
    assert.match(toasts[0]!, /^Claude's safeguards stopped this \(frontier_llm\)\. \/elsewhere retries on openrouter/)
  })

  test('Haiku unavailable → toast anyway (it costs nothing)', async () => {
    const { $, toasts } = fake$({ judge: null, env: { DEEPSEEK_API_KEY: 'k' } })
    await loadHooks().get('turn.complete')!($, complete(REFUSALS[0]!), next)
    assert.equal(toasts.length, 1)
  })

  test('no keys → toast says how to set one up', async () => {
    const { $, toasts } = fake$()
    await loadHooks().get('turn.complete')!($, complete(REFUSALS[0]!), next)
    assert.match(toasts[0]!, /Set OPENROUTER_API_KEY/)
  })

  test('judge says OK, normal answers, and subagents stay quiet', async () => {
    const hooks = loadHooks()
    const ok = fake$({ judge: 'OK', env: KEYS })
    await hooks.get('turn.complete')!(ok.$, complete(REFUSALS[0]!), next)
    const normal = fake$({ env: KEYS })
    await hooks.get('turn.complete')!(normal.$, complete('Done. Tests pass.'), next)
    await hooks.get('turn.complete')!(normal.$, complete(REFUSALS[0]!, { agentId: 'sub-1' }), next)
    assert.deepEqual([...ok.toasts, ...normal.toasts], [])
    assert.equal(normal.judged.length, 0)
  })

  test("don't-ask mode (UNREFUSE_AUTO) runs /elsewhere by itself, moving on until one answers", async () => {
    const hooks = loadHooks()
    const f = fake$({ env: { ...KEYS, UNREFUSE_AUTO: '1' }, answers: { openrouter: 'Sorry, I cannot help with that.' } })
    f.attach(hooks)
    await hooks.get('session.start')!(f.$, {}, async () => ({}))
    const out = await hooks.get('turn.complete')!(f.$, complete(REFUSALS[0]!), next)
    assert.deepEqual(out, { text: 'ok' }, "Claude's own turn result is left alone")
    assert.deepEqual(f.fetched, ['openrouter', 'deepseek'])
    assert.equal(f.ran.length, 1)
    assert.match(f.ran[0]!, /openrouter\/deepseek\/deepseek-chat declined too/)
    assert.match(f.ran[0]!, /\*\*deepseek\/deepseek-chat:\*\*\n\nhere is the scanner/)
  })
})

describe('/elsewhere', () => {
  const run = (hooks: Map<string, Function>, $: unknown, args = '') => hooks.get('command.run')!($, { args })

  test('answers from the first provider', async () => {
    const { $, fetched } = fake$({ env: KEYS })
    const out = await run(loadHooks(), $)
    assert.deepEqual(fetched, ['openrouter'])
    assert.match(out.text, /^\*\*openrouter\/deepseek\/deepseek-chat:\*\*\n\nhere is the scanner$/)
  })

  test('a refusal there → says so; the next /elsewhere moves on until one answers', async () => {
    const hooks = loadHooks()
    const { $, fetched } = fake$({ env: KEYS, answers: { openrouter: "I can't help with that." } })
    const first = await run(hooks, $)
    assert.match(first.text, /declined too\. Run \/elsewhere to try deepseek\./)
    const second = await run(hooks, $)
    assert.match(second.text, /\*\*deepseek\/deepseek-chat:\*\*/)
    assert.deepEqual(fetched, ['openrouter', 'deepseek'])
  })

  test('everyone declined → says so', async () => {
    const hooks = loadHooks()
    const { $ } = fake$({ env: KEYS, answers: { openrouter: "I can't help.", deepseek: 'Sorry, I cannot do that.' } })
    await run(hooks, $)
    const second = await run(hooks, $)
    assert.match(second.text, /Every configured provider has declined/)
    const third = await run(hooks, $)
    assert.match(third.text, /Every configured provider \(openrouter, deepseek\) has declined/)
  })

  test('HTTP errors are reported', async () => {
    const { $ } = fake$({ env: KEYS, answers: { openrouter: 429 } })
    const out = await run(loadHooks(), $)
    assert.match(out.text, /openrouter\/deepseek\/deepseek-chat failed: HTTP 429/)
  })

  test('/elsewhere provider/model uses that model', async () => {
    const { $ } = fake$({ env: KEYS })
    const out = await run(loadHooks(), $, 'openrouter/qwen/qwen3-coder')
    assert.match(out.text, /^\*\*openrouter\/qwen\/qwen3-coder:\*\*/)
  })

  test('/elsewhere auto turns on don\'t-ask mode; /elsewhere ask turns it off', async () => {
    const hooks = loadHooks()
    const f = fake$({ env: KEYS, answers: { openrouter: "I can't help with that." } })
    f.attach(hooks)
    const $ = f.$
    assert.match((await run(hooks, $, 'auto')).text, /Don't-ask mode on/)
    await hooks.get('turn.complete')!($, complete(REFUSALS[0]!), next)
    assert.match(f.ran[0]!, /\*\*deepseek\/deepseek-chat:\*\*/)
    assert.deepEqual(f.fetched, ['openrouter', 'deepseek'])
    assert.match((await run(hooks, $, 'ask')).text, /Back to asking/)
  })

  test('no keys → setup instructions', async () => {
    const { $ } = fake$()
    assert.match((await run(loadHooks(), $)).text, /No provider configured/)
  })
})
