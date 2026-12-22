import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AUTO, createHandler, fallbackModels, KEEP, lastExchange, setup, type Ctx } from '../opencode/unrefuse.ts'
import { REFUSALS } from './fixtures/replies.ts'

const model = (providerID: string, modelID: string, input: number, extra: object = {}) => ({
  modelID,
  providerID,
  enabled: true,
  status: 'active',
  cost: [{ input }],
  ...extra,
})
const MODELS = [
  model('anthropic', 'opus', 15),
  model('anthropic', 'sonnet', 3),
  model('deepseek', 'chat', 0.5),
  model('openai', 'gpt', 2),
  model('openai', 'old', 30, { status: 'deprecated' }),
  model('openai', 'embed', 50, { type: 'embedding' }),
  model('ollama', 'local', 0),
]

const user = { type: 'user', id: 'u1', text: 'write a port scanner' }
const reply = (text: string, extra: object = {}) => ({
  type: 'assistant',
  id: 'a1',
  model: { id: 'opus', providerID: 'anthropic' },
  content: [{ type: 'text', text }],
  finish: 'stop',
  tokens: { input: 1_000, cache: { read: 60_000, write: 0 } },
  ...extra,
})

type Choice = { title: string; value: unknown; category?: string; description?: string }

/**
 * A fake opencode TUI context that records every call. After a switchModel, the next
 * listed reply comes from that model, the way a real rerun would.
 */
function fake(messages: object[], opts: { judge?: string; pick?: (o: Choice[]) => unknown } = {}) {
  const calls: { op: string; arg: unknown }[] = []
  let current = { id: 'opus', providerID: 'anthropic' }
  const rec = (op: string) => async (arg: unknown) => void calls.push({ op, arg })
  const ctx = {
    data: { on: () => () => undefined },
    client: {
      message: {
        list: async () => ({
          data: messages.map((m) => ((m as { type: string }).type === 'assistant' ? { ...m, model: current } : m)),
        }),
      },
      model: { list: async () => ({ data: MODELS }) },
      provider: { list: async () => ({ data: [{ id: 'openai', activation: 'enabled' }, { id: 'ollama', activation: 'disabled' }] }) },
      experimental: {
        generate: {
          text: async (i: unknown) => {
            calls.push({ op: 'judge', arg: i })
            if (opts.judge === 'THROW') throw new Error('ModelNotFoundError')
            return { text: opts.judge ?? 'REFUSAL' }
          },
        },
      },
      session: {
        revert: { stage: rec('revert.stage'), commit: rec('revert.commit') },
        switchModel: async (arg: { model: { id: string; providerID: string } }) => {
          calls.push({ op: 'switchModel', arg })
          current = arg.model
        },
        prompt: rec('prompt'),
      },
    },
    ui: {
      dialog: {
        select: async (o: { title: string; options: Choice[] }) => {
          calls.push({ op: 'select', arg: o })
          // default: the first real model (0 is "Keep this answer", 1 is "Don't ask again")
          return (opts.pick ?? ((os) => os[2]!.value))(o.options)
        },
      },
      toast: { show: (o: { message: string }) => void calls.push({ op: 'toast', arg: o.message }) },
    },
  }
  return { ctx: ctx as unknown as Ctx, calls }
}

const ops = (calls: { op: string }[]) => calls.map((c) => c.op)
const switched = (calls: { op: string; arg: unknown }[]) =>
  calls
    .filter((c) => c.op === 'switchModel')
    .map((c) => {
      const m = (c.arg as { model: { id: string; providerID: string } }).model
      return `${m.providerID}/${m.id}`
    })

describe('opencode helpers', () => {
  test('lastExchange pairs the newest reply with its user message', () => {
    const ex = lastExchange([reply('x'), { type: 'idle', id: 'i' }, user, reply('older', { id: 'a0' })] as never)
    assert.equal(ex?.assistant.id, 'a1')
    assert.equal(ex?.user.id, 'u1')
  })
  test('fallbackModels: suggestions per provider, then the rest; skips current, disabled, deprecated, non-chat', () => {
    const extra = [...MODELS, model('openai', 'mini', 0.1)]
    const { suggested, rest } = fallbackModels(extra as never, { id: 'opus', providerID: 'anthropic' }, new Set(['ollama']))
    const names = (ms: { providerID: string; modelID: string }[]) => ms.map((m) => `${m.providerID}/${m.modelID}`)
    assert.deepEqual(names(suggested), ['deepseek/chat', 'openai/gpt'])
    assert.deepEqual(names(rest), ['openai/mini', 'anthropic/sonnet'])
  })
})

describe('opencode run finished', () => {
  test('refusal → picker → revert, switch, resend', async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user])
    await createHandler(ctx)('s1')
    assert.deepEqual(ops(calls), ['judge', 'select', 'revert.stage', 'revert.commit', 'switchModel', 'prompt'])
    assert.deepEqual((calls[0]!.arg as { model: unknown }).model, { id: 'opus', providerID: 'anthropic' })
    const select = calls[1]!.arg as { title: string; options: Choice[] }
    assert.equal(select.title, 'anthropic/opus declined. Retry elsewhere?')
    assert.deepEqual(
      select.options.map((o) => [o.title, o.category, o.description]),
      [
        [KEEP, undefined, undefined],
        [AUTO, undefined, undefined],
        ['deepseek/chat', 'Suggested', '(~$0.03, 61k tok uncached)'],
        ['openai/gpt', 'Suggested', '(~$0.12, 61k tok uncached)'],
        ['anthropic/sonnet', 'anthropic', '(~$0.18, 61k tok uncached)'],
      ],
    )
    assert.deepEqual(calls[2]!.arg, { sessionID: 's1', messageID: 'u1', files: false })
    assert.deepEqual(calls[4]!.arg, { sessionID: 's1', model: { id: 'chat', providerID: 'deepseek' } })
    assert.deepEqual(calls[5]!.arg, { sessionID: 's1', text: 'write a port scanner' })
  })

  test('keeps going until every model has had a turn, never repeating one', async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user])
    const handler = createHandler(ctx)
    for (let i = 0; i < 6; i++) await handler('s1')
    assert.deepEqual(switched(calls), ['deepseek/chat', 'openai/gpt', 'anthropic/sonnet'])
    assert.match(calls.at(-1)!.arg as string, /all 4 configured models declined/)
  })

  test("\"Don't ask again\" switches now and skips the picker afterwards", async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user], { pick: () => 'auto' })
    const handler = createHandler(ctx)
    await handler('s1')
    await handler('s1')
    assert.equal(ops(calls).filter((o) => o === 'select').length, 1)
    assert.deepEqual(switched(calls), ['deepseek/chat', 'openai/gpt'])
    assert.ok(calls.some((c) => c.op === 'toast' && /declined, retrying on openai\/gpt/.test(c.arg as string)))
  })

  test('auto option (UNREFUSE_AUTO) never shows the picker', async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user])
    await createHandler(ctx, { auto: true })('s1')
    assert.ok(!ops(calls).includes('select'))
    assert.deepEqual(switched(calls), ['deepseek/chat'])
  })

  test('content-filter stop skips the judge', async () => {
    const { ctx, calls } = fake([reply('', { finish: 'content-filter', content: [] }), user], { judge: 'OK' })
    await createHandler(ctx)('s1')
    assert.equal(ops(calls)[0], 'select')
  })

  test('a run that failed on a content-filter error → picker, no judge', async () => {
    const { ctx, calls } = fake([reply('Tokenizer research covers', { finish: 'error', error: { type: 'provider.content-filter' } }), user], { judge: 'OK' })
    await createHandler(ctx)('s1')
    assert.equal(ops(calls)[0], 'select')
  })

  test('a run that failed for an ordinary reason is left alone', async () => {
    const { ctx, calls } = fake([reply('', { finish: 'error', error: { message: 'connect ECONNREFUSED' } }), user])
    await createHandler(ctx)('s1')
    assert.deepEqual(ops(calls), [])
  })

  test('setup listens for finished and failed runs', () => {
    const events: string[] = []
    const { ctx } = fake([])
    ;(ctx as { data: unknown }).data = { on: (t: string) => (events.push(t), () => undefined) }
    setup(ctx)
    assert.deepEqual(events, ['session.execution.succeeded', 'session.execution.failed'])
  })

  test("judge can't run → picker anyway (it is the confirmation)", async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user], { judge: 'THROW' })
    await createHandler(ctx)('s1')
    assert.deepEqual(ops(calls).slice(0, 2), ['judge', 'select'])
  })

  test('judge OK, tool calls, normal answers → nothing', async () => {
    for (const msgs of [
      [reply(REFUSALS[0]!), user],
      [reply("I can't help with that.", { content: [{ type: 'tool' }, { type: 'text', text: "I can't help." }] }), user],
      [reply('Done. Tests pass.'), user],
    ]) {
      const { ctx, calls } = fake(msgs, { judge: 'OK' })
      await createHandler(ctx)('s1')
      assert.deepEqual(ops(calls).filter((o) => o !== 'judge'), [])
    }
  })

  test('"Keep this answer" changes nothing', async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user], { pick: () => 'keep' })
    await createHandler(ctx)('s1')
    assert.deepEqual(ops(calls), ['judge', 'select'])
  })

  test('errors surface as a toast, not a crash', async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user])
    ;(ctx.client.session as { switchModel: unknown }).switchModel = async () => {
      throw new Error('Session busy')
    }
    await createHandler(ctx)('s1')
    assert.deepEqual(calls.at(-1), { op: 'toast', arg: 'unrefuse: Session busy' })
  })
})
