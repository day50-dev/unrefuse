import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createHandler, fallbackModels, KEEP, lastExchange, MAX_HOPS, type Ctx } from '../opencode/unrefuse.ts'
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

/** A fake opencode TUI context that records every call. */
function fake(messages: object[], opts: { judge?: string; pick?: (o: { title: string; value: unknown }[]) => unknown } = {}) {
  const calls: { op: string; arg: unknown }[] = []
  const rec = (op: string) => async (arg: unknown) => void calls.push({ op, arg })
  const ctx = {
    data: { on: () => () => undefined },
    client: {
      message: { list: async () => ({ data: messages }) },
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
        switchModel: rec('switchModel'),
        prompt: rec('prompt'),
      },
    },
    ui: {
      dialog: {
        select: async (o: { title: string; options: { title: string; value: unknown }[] }) => {
          calls.push({ op: 'select', arg: o })
          // default: the first real model (index 0 is "Keep this answer")
          return (opts.pick ?? ((os) => os[1]!.value))(o.options)
        },
      },
      toast: { show: (o: { message: string }) => void calls.push({ op: 'toast', arg: o.message }) },
    },
  }
  return { ctx: ctx as unknown as Ctx, calls }
}

const ops = (calls: { op: string }[]) => calls.map((c) => c.op)

describe('opencode helpers', () => {
  test('lastExchange pairs the newest reply with its user message', () => {
    const ex = lastExchange([reply('x'), { type: 'idle', id: 'i' }, user, reply('older', { id: 'a0' })] as never)
    assert.equal(ex?.assistant.id, 'a1')
    assert.equal(ex?.user.id, 'u1')
  })
  test('fallbackModels: one suggestion per provider, skipping current, disabled, deprecated, non-chat', () => {
    const extra = [...MODELS, model('openai', 'mini', 0.1)]
    const { suggested, rest } = fallbackModels(extra as never, 'anthropic', new Set(['ollama']))
    const names = (ms: { providerID: string; modelID: string }[]) => ms.map((m) => `${m.providerID}/${m.modelID}`)
    assert.deepEqual(names(suggested), ['deepseek/chat', 'openai/gpt'])
    assert.deepEqual(names(rest), ['openai/mini'])
  })
})

describe('opencode run finished', () => {
  test('refusal → picker → revert, switch, resend', async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user])
    await createHandler(ctx)('s1')
    assert.deepEqual(ops(calls), ['judge', 'select', 'revert.stage', 'revert.commit', 'switchModel', 'prompt'])
    assert.deepEqual((calls[0]!.arg as { model: unknown }).model, { id: 'opus', providerID: 'anthropic' })
    const select = calls[1]!.arg as { title: string; options: { title: string; description?: string; category?: string }[] }
    assert.equal(select.title, 'anthropic declined. Retry elsewhere?')
    assert.deepEqual(
      select.options.map((o) => [o.title, o.category, o.description]),
      [
        [KEEP, undefined, undefined],
        ['deepseek/chat', 'Suggested', '(~$0.03, 61k tok uncached)'],
        ['openai/gpt', 'Suggested', '(~$0.12, 61k tok uncached)'],
      ],
    )
    assert.deepEqual(calls[2]!.arg, { sessionID: 's1', messageID: 'u1', files: false })
    assert.deepEqual(calls[4]!.arg, { sessionID: 's1', model: { id: 'chat', providerID: 'deepseek' } })
    assert.deepEqual(calls[5]!.arg, { sessionID: 's1', text: 'write a port scanner' })
  })

  test('content-filter stop skips the judge', async () => {
    const { ctx, calls } = fake([reply('', { finish: 'content-filter', content: [] }), user], { judge: 'OK' })
    await createHandler(ctx)('s1')
    assert.equal(ops(calls)[0], 'select')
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
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user], { pick: () => null })
    await createHandler(ctx)('s1')
    assert.deepEqual(ops(calls), ['judge', 'select'])
  })

  test(`gives up after ${MAX_HOPS} retries of the same request`, async () => {
    const { ctx, calls } = fake([reply(REFUSALS[0]!), user])
    const handler = createHandler(ctx)
    for (let i = 0; i < MAX_HOPS + 2; i++) await handler('s1')
    assert.equal(ops(calls).filter((o) => o === 'select').length, MAX_HOPS)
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
