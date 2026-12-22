import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createTurnEndHandler, KEEP, MAX_HOPS } from '../pi/index.ts'
import { REFUSALS } from './fixtures/replies.ts'

const model = (provider: string, id: string, input: number) => ({ provider, id, cost: { input } })
const MODELS = [model('anthropic', 'opus', 15), model('deepseek', 'chat', 0.5), model('openai', 'gpt', 2)]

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

/** A fake pi: records what the extension asked for and answers like pi would. */
function fakes(opts: { judge?: string | Error; judgeStop?: string; pick?: (labels: string[]) => string | undefined; setModel?: boolean } = {}) {
  const calls = { select: [] as string[][], setModel: [] as unknown[], notify: [] as string[], judgedWith: [] as unknown[] }
  const ctx = {
    hasUI: true,
    model: MODELS[0],
    scopedModels: [],
    getContextUsage: () => ({ tokens: 61_000 }),
    modelRegistry: {
      getAvailableOfType: async () => [],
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
        // default: the first real model (index 0 is "Keep this answer")
        return (opts.pick ?? ((l) => l[1]))(labels)
      },
      notify: (msg: string) => calls.notify.push(msg),
    },
  }
  const pi = {
    setModel: async (m: unknown) => {
      calls.setModel.push(m)
      return opts.setModel ?? true
    },
  }
  return { ctx: ctx as never, pi: pi as never, calls }
}

describe('pi turn_end', () => {
  test('refusal → picker → switch model, hide reply, rerun', async () => {
    const { ctx, pi, calls } = fakes()
    const out = await createTurnEndHandler(pi)(turn(assistant(REFUSALS[0]!)), ctx)
    assert.deepEqual(calls.select[0], [
      KEEP,
      'deepseek/chat (~$0.03, 61k tok uncached)',
      'openai/gpt (~$0.12, 61k tok uncached)',
    ])
    assert.deepEqual(calls.setModel, [MODELS[1]])
    assert.deepEqual(out, {
      entries: [{ type: 'context_edit', targetId: 'entry-1', replacement: null }],
      continue: true,
    })
  })

  test('judges with the model that just answered', async () => {
    const { ctx, pi, calls } = fakes()
    await createTurnEndHandler(pi)(turn(assistant(REFUSALS[0]!)), ctx)
    assert.deepEqual(calls.judgedWith, [MODELS[0]])
  })

  test("judge errors or returns nothing → picker anyway (it is the confirmation)", async () => {
    for (const opts of [{ judge: new Error('boom') }, { judgeStop: 'error' }, { judge: '', judgeStop: 'length' }]) {
      const { ctx, pi, calls } = fakes(opts)
      await createTurnEndHandler(pi)(turn(assistant(REFUSALS[0]!)), ctx)
      assert.equal(calls.select.length, 1, JSON.stringify(opts))
    }
  })

  test('judge says OK → nothing happens', async () => {
    const { ctx, pi, calls } = fakes({ judge: 'OK' })
    assert.equal(await createTurnEndHandler(pi)(turn(assistant(REFUSALS[0]!)), ctx), undefined)
    assert.equal(calls.select.length, 0)
  })

  test('normal answers never reach the judge or picker', async () => {
    const { ctx, pi, calls } = fakes()
    const handler = createTurnEndHandler(pi)
    await handler(turn(assistant('Done. I updated src/app.ts.')), ctx)
    await handler(turn(assistant("I can't help with that.", { content: [{ type: 'toolCall' }] })), ctx)
    await handler(turn(assistant("I can't help with that."), { toolResults: [{}] }), ctx)
    await handler(turn(assistant("I can't help with that."), { outcome: 'aborted' }), ctx)
    assert.equal(calls.select.length, 0)
  })

  test('"Keep this answer" leaves everything alone', async () => {
    const { ctx, pi, calls } = fakes({ pick: () => KEEP })
    assert.equal(await createTurnEndHandler(pi)(turn(assistant(REFUSALS[0]!)), ctx), undefined)
    assert.equal(calls.setModel.length, 0)
  })

  test('missing credentials → error, no rerun', async () => {
    const { ctx, pi, calls } = fakes({ setModel: false })
    assert.equal(await createTurnEndHandler(pi)(turn(assistant(REFUSALS[0]!)), ctx), undefined)
    assert.match(calls.notify[0]!, /no credentials/)
  })

  test(`stops offering after ${MAX_HOPS} hops`, async () => {
    const { ctx, pi, calls } = fakes()
    const handler = createTurnEndHandler(pi, { hops: 0 })
    for (let i = 0; i < MAX_HOPS + 2; i++) await handler(turn(assistant(REFUSALS[0]!)), ctx)
    assert.equal(calls.select.length, MAX_HOPS)
  })

  test('no UI (print/json mode) → silent', async () => {
    const { ctx, pi, calls } = fakes()
    ;(ctx as { hasUI: boolean }).hasUI = false
    await createTurnEndHandler(pi)(turn(assistant(REFUSALS[0]!)), ctx)
    assert.equal(calls.select.length, 0)
  })
})
