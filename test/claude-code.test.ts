import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { chooseProvider, register, SYSTEM, toChat, type Msg } from '../hooks/register.ts'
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

describe('chooseProvider', () => {
  const avail = [
    { name: 'openrouter', baseUrl: 'u', model: 'm' },
    { name: 'deepseek', baseUrl: 'u', model: 'm' },
  ]
  test('defaults to the first', () => assert.equal(chooseProvider(avail, '')?.name, 'openrouter'))
  test('picks by name, case-insensitive', () => assert.equal(chooseProvider(avail, ' DeepSeek ')?.name, 'deepseek'))
  test('unknown name → undefined', () => assert.equal(chooseProvider(avail, 'openai'), undefined))
})

/** Load the hooks module with a recording `on`, then drive turn.complete with a fake `$`. */
function loadHooks() {
  const hooks = new Map<string, Function>()
  register(((event: string, a: unknown, b?: unknown) => {
    hooks.set(event, (b ?? a) as Function)
    return { catch: () => undefined }
  }) as never, {} as never)
  return hooks
}

function fake$(opts: { judge?: string | null; env?: Record<string, string> } = {}) {
  const toasts: string[] = []
  const judged: string[] = []
  const $ = {
    env: { get: async (k: string) => opts.env?.[k] },
    model: {
      complete: async (r: { prompt: string }) => {
        judged.push(r.prompt)
        if (opts.judge === null) return { isAnswered: false, reason: 'api-error' }
        return { isAnswered: true, text: opts.judge ?? 'REFUSAL' }
      },
    },
    ui: { toast: (t: string) => toasts.push(t) },
  }
  return { $, toasts, judged }
}

const complete = (answer: string, extra: object = {}) => ({
  reason: 'answer',
  answer,
  usage: { input_tokens: 1_000, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 0 },
  ...extra,
})
const next = async () => ({ text: 'ok' })

describe('turn.complete', () => {
  test('refusal + key → toast naming /elsewhere and the token count', async () => {
    const { $, toasts, judged } = fake$({ env: { DEEPSEEK_API_KEY: 'k' } })
    await loadHooks().get('turn.complete')!($, complete(REFUSALS[0]!), next)
    assert.equal(judged.length, 1)
    assert.ok(!judged[0]!.includes('write a scanner'), 'judge must not see the request')
    assert.deepEqual(toasts, ['Claude declined. /elsewhere retries on deepseek (~61k tokens, uncached)'])
  })

  test('API-level refusal skips the judge', async () => {
    const { $, toasts, judged } = fake$({ env: { OPENROUTER_API_KEY: 'k' } })
    await loadHooks().get('turn.complete')!($, complete('', { reason: 'refusal' }), next)
    assert.equal(judged.length, 0)
    assert.equal(toasts.length, 1)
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
    const ok = fake$({ judge: 'OK', env: { DEEPSEEK_API_KEY: 'k' } })
    await hooks.get('turn.complete')!(ok.$, complete(REFUSALS[0]!), next)
    const normal = fake$({ env: { DEEPSEEK_API_KEY: 'k' } })
    await hooks.get('turn.complete')!(normal.$, complete('Done. Tests pass.'), next)
    await hooks.get('turn.complete')!(normal.$, complete(REFUSALS[0]!, { agentId: 'sub-1' }), next)
    assert.deepEqual([...ok.toasts, ...normal.toasts], [])
    assert.equal(normal.judged.length, 0)
  })
})
