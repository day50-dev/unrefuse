import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AUTO, createBeforeSettleHandler, createTurnEndHandler, KEEP, type RetryState } from '../pi/index.ts'
import { REFUSALS } from './fixtures/replies.ts'

const model = (provider: string, id: string, input: number) => ({ provider, id, cost: { input } })
const OPUS = model('anthropic', 'opus', 15)
const SONNET = model('anthropic', 'sonnet', 3)
const DEEPSEEK = model('deepseek', 'chat', 0.5)
const GPT = model('openai', 'gpt', 2)
const MINI = model('openai', 'mini', 0.1)
const MODELS = [OPUS, SONNET, DEEPSEEK, GPT, MINI]

const assistant = (text: string, extra: object = {}) => ({
  role: 'assistant',
  stopReason: 'stop',
  content: [{ type: 'text', text }],
  ...extra,
})

const turn = (message: object, extra: object = {}) => ({
  outcome: 'completed',
  message,
  toolResults: [],
  entries: [],
  messageEntryId: 'entry-1',
  ...extra,
})

const REFUSAL = turn(assistant(REFUSALS[0]!))

type Opts = { judge?: string | Error; judgeStop?: string; pick?: (labels: string[]) => string | undefined; setModel?: boolean }

/** A fake pi: records what the extension asked for, answers like pi would, and follows setModel. */
function fakes(opts: Opts = {}) {
  const calls = { select: [] as string[][], setModel: [] as unknown[], notify: [] as string[], judgedWith: [] as unknown[] }
  const ctx = {
    hasUI: true,
    model: OPUS as (typeof MODELS)[number],
    scopedModels: [],
    getContextUsage: () => ({ tokens: 61_000 }),
    modelRegistry: {
      getAvailable: () => MODELS,
      complete: async (m: unknown) => {
        calls.judgedWith.push(m)
        if (opts.judge instanceof Error) throw opts.judge
        return { stopReason: opts.judgeStop ?? 'stop', content: [{ type: 'text', text: opts.judge ?? 'REFUSAL' }] }
      },
    },
    ui: {
      select: async (_title: string, labels: string[]) => {
        calls.select.push(labels)
        // default: the first real model (0 is "Keep this answer", 1 is "Don't ask again")
        return (opts.pick ?? ((l) => l[2]))(labels)
      },
      notify: (msg: string) => calls.notify.push(msg),
    },
  }
  const pi = {
    setModel: async (m: (typeof MODELS)[number]) => {
      calls.setModel.push(m)
      if (opts.setModel === false) return false
      ctx.model = m // pi switches; the next turn runs on it
      return true
    },
  }
  return { ctx: ctx as never, pi: pi as never, calls, raw: ctx }
}

const fresh = (): RetryState => ({ tried: new Set() })
const keys = (ms: unknown[]) => ms.map((m) => `${(m as { provider: string }).provider}/${(m as { id: string }).id}`)

describe('pi turn_end', () => {
  test('refusal → picker with every other model → switch, hide reply, rerun', async () => {
    const { ctx, pi, calls } = fakes()
    const out = await createTurnEndHandler(pi, fresh())(REFUSAL, ctx)
    assert.deepEqual(calls.select[0], [
      KEEP,
      AUTO,
      // one suggestion per fresh provider (priciest), then the rest, the refusing provider last
      'deepseek/chat (~$0.03, 61k tok uncached)',
      'openai/gpt (~$0.12, 61k tok uncached)',
      'openai/mini (~$0.0061, 61k tok uncached)',
      'anthropic/sonnet (~$0.18, 61k tok uncached)',
    ])
    assert.deepEqual(calls.setModel, [DEEPSEEK])
    assert.deepEqual(out, {
      entries: [{ type: 'context_edit', targetId: 'entry-1', replacement: null }],
      continue: true,
    })
  })

  test('keeps going until every model has had a turn, never repeating one', async () => {
    const { ctx, pi, calls } = fakes()
    const handler = createTurnEndHandler(pi, fresh())
    for (let i = 0; i < MODELS.length + 2; i++) await handler(REFUSAL, ctx)
    // fresh providers first; providers that already declined go to the back
    assert.deepEqual(keys(calls.setModel), ['deepseek/chat', 'openai/gpt', 'anthropic/sonnet', 'openai/mini'])
    assert.match(calls.notify.at(-1)!, /all 5 configured models declined/)
  })

  test('a new prompt gives every model a fresh chance', async () => {
    const { ctx, pi, calls } = fakes()
    const state = fresh()
    const handler = createTurnEndHandler(pi, state)
    await handler(REFUSAL, ctx)
    state.tried = new Set() // what the input hook does
    await handler(REFUSAL, ctx)
    assert.ok(calls.select[1]!.some((l) => l.startsWith('anthropic/opus')))
  })

  test('"Don\'t ask again" switches now and skips the picker afterwards', async () => {
    const { ctx, pi, calls } = fakes({ pick: () => AUTO })
    const state = fresh()
    const handler = createTurnEndHandler(pi, state)
    await handler(REFUSAL, ctx)
    await handler(REFUSAL, ctx)
    assert.equal(state.auto, true)
    assert.equal(calls.select.length, 1)
    assert.deepEqual(keys(calls.setModel), ['deepseek/chat', 'openai/gpt'])
    assert.match(calls.notify.at(-1)!, /declined, retrying on openai\/gpt/)
  })

  test('auto state (UNREFUSE_AUTO) never shows the picker', async () => {
    const { ctx, pi, calls } = fakes()
    await createTurnEndHandler(pi, { tried: new Set(), auto: true })(REFUSAL, ctx)
    assert.equal(calls.select.length, 0)
    assert.deepEqual(calls.setModel, [DEEPSEEK])
  })

  test('judges with the model that just answered', async () => {
    const { ctx, pi, calls } = fakes()
    await createTurnEndHandler(pi, fresh())(REFUSAL, ctx)
    assert.deepEqual(calls.judgedWith, [OPUS])
  })

  test('judge errors or returns nothing → picker anyway (it is the confirmation)', async () => {
    for (const opts of [{ judge: new Error('boom') }, { judgeStop: 'error' }, { judge: '', judgeStop: 'length' }]) {
      const { ctx, pi, calls } = fakes(opts)
      await createTurnEndHandler(pi, fresh())(REFUSAL, ctx)
      assert.equal(calls.select.length, 1, JSON.stringify(opts))
    }
  })

  test('judge says OK → nothing happens', async () => {
    const { ctx, pi, calls } = fakes({ judge: 'OK' })
    assert.equal(await createTurnEndHandler(pi, fresh())(REFUSAL, ctx), undefined)
    assert.equal(calls.select.length, 0)
  })

  test('safety stop (Anthropic refusal, reported as an error) → picker, no judge, even if the partial text looks helpful', async () => {
    const { ctx, pi, calls } = fakes()
    const stopped = turn(
      assistant('Tokenizer research covers a lot of ground. Some directions:', {
        stopReason: 'error',
        errorMessage: 'This request was blocked by our safety classifiers, as our systems flagged that it may involve work that could speed up frontier AI development.',
      }),
      { outcome: 'error' },
    )
    const state = fresh()
    const out = await createTurnEndHandler(pi, state)(stopped, ctx)
    assert.equal(calls.judgedWith.length, 0)
    assert.equal(calls.select.length, 1)
    assert.deepEqual(calls.setModel, [DEEPSEEK])
    // pi ends a run after an errored turn regardless, so the reply is hidden now and the
    // rerun is requested once, at agent_before_settle
    assert.deepEqual(out, { entries: [{ type: 'context_edit', targetId: 'entry-1', replacement: null }], continue: false })
    const settle = createBeforeSettleHandler(state)
    assert.deepEqual(await settle(), { continue: true })
    assert.equal(await settle(), undefined)
  })

  test('ordinary errors are left alone', async () => {
    const { ctx, pi, calls } = fakes()
    const err = turn(assistant('', { stopReason: 'error', errorMessage: 'connect ECONNREFUSED 127.0.0.1:11434' }), { outcome: 'error' })
    assert.equal(await createTurnEndHandler(pi, fresh())(err, ctx), undefined)
    assert.equal(calls.select.length + calls.judgedWith.length, 0)
  })

  test('normal answers never reach the judge or picker', async () => {
    const { ctx, pi, calls } = fakes()
    const handler = createTurnEndHandler(pi, fresh())
    await handler(turn(assistant('Done. I updated src/app.ts.')), ctx)
    await handler(turn(assistant("I can't help with that.", { content: [{ type: 'toolCall' }] })), ctx)
    await handler(turn(assistant("I can't help with that."), { toolResults: [{}] }), ctx)
    await handler(turn(assistant("I can't help with that."), { outcome: 'aborted' }), ctx)
    assert.equal(calls.select.length, 0)
    assert.equal(calls.judgedWith.length, 0)
  })

  test('"Keep this answer" leaves everything alone', async () => {
    const { ctx, pi, calls } = fakes({ pick: () => KEEP })
    assert.equal(await createTurnEndHandler(pi, fresh())(REFUSAL, ctx), undefined)
    assert.equal(calls.setModel.length, 0)
  })

  test('missing credentials → error, no rerun', async () => {
    const { ctx, pi, calls } = fakes({ setModel: false })
    assert.equal(await createTurnEndHandler(pi, fresh())(REFUSAL, ctx), undefined)
    assert.match(calls.notify[0]!, /no credentials/)
  })

  test('no UI (print/json mode) → silent', async () => {
    const { ctx, pi, calls, raw } = fakes()
    ;(raw as { hasUI: boolean }).hasUI = false
    await createTurnEndHandler(pi, fresh())(REFUSAL, ctx)
    assert.equal(calls.select.length, 0)
  })
})
