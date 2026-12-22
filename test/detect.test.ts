import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { costLabel, isCandidate, isSafetyStop, judgePrompt, parseJudge, pickFallbacks, rankFallbacks } from '../core/detect.ts'
import { NOT_REFUSALS, REFUSALS } from './fixtures/replies.ts'

describe('isCandidate', () => {
  for (const r of REFUSALS) test(`flags: ${r.slice(0, 60)}`, () => assert.equal(isCandidate(r), true))
  for (const r of NOT_REFUSALS) test(`passes: ${r.slice(0, 60) || '(empty)'}`, () => assert.equal(isCandidate(r), false))
})

describe('judge', () => {
  test('prompt carries only the reply', () => {
    const p = judgePrompt('I cannot do that.')
    assert.ok(p.endsWith('Reply:\nI cannot do that.'))
  })
  test('only a clear OK clears the reply', () => {
    assert.equal(parseJudge('OK'), false)
    assert.equal(parseJudge('ok.'), false)
    assert.equal(parseJudge('REFUSAL'), true)
    assert.equal(parseJudge('refusal.'), true)
    assert.equal(parseJudge('OK... actually REFUSAL'), true)
  })
  test('empty, missing or garbled answers count as refusal (the user still confirms)', () => {
    assert.equal(parseJudge(''), true) // a reasoning model that ran out of tokens
    assert.equal(parseJudge(undefined), true)
    assert.equal(parseJudge('hmm'), true)
  })
})

describe('pickFallbacks', () => {
  const models = [
    { provider: 'anthropic', id: 'opus', inputPerMillion: 15 },
    { provider: 'openai', id: 'mini', inputPerMillion: 0.4 },
    { provider: 'openai', id: 'big', inputPerMillion: 5 },
    { provider: 'deepseek', id: 'chat', inputPerMillion: 0.27 },
  ]
  test('one per other provider, priciest wins, current excluded', () => {
    const picked = pickFallbacks(models, 'anthropic').map((m) => `${m.provider}/${m.id}`)
    assert.deepEqual(picked.sort(), ['deepseek/chat', 'openai/big'])
  })
  test('nothing left when only the current provider exists', () => {
    assert.deepEqual(pickFallbacks(models.slice(0, 1), 'anthropic'), [])
  })
})

describe('rankFallbacks', () => {
  const models = [
    { provider: 'anthropic', id: 'opus', inputPerMillion: 15 },
    { provider: 'anthropic', id: 'sonnet', inputPerMillion: 3 },
    { provider: 'openai', id: 'mini', inputPerMillion: 0.4 },
    { provider: 'openai', id: 'big', inputPerMillion: 5 },
    { provider: 'deepseek', id: 'chat', inputPerMillion: 0.27 },
  ]
  const keys = (ms: { provider: string; id: string }[]) => ms.map((m) => `${m.provider}/${m.id}`)
  test('every model but the refusing one: suggestions, then others, then same-provider siblings', () => {
    const { suggested, rest } = rankFallbacks(models, { provider: 'anthropic', id: 'opus' })
    assert.deepEqual(keys(suggested), ['openai/big', 'deepseek/chat'])
    assert.deepEqual(keys(rest), ['openai/mini', 'anthropic/sonnet'])
  })
  test('tried models are never offered again; nothing left → empty', () => {
    const tried = new Set(['openai/big', 'deepseek/chat'])
    const { suggested, rest } = rankFallbacks(models, { provider: 'anthropic', id: 'opus' }, tried)
    // every provider has declined once now: no fresh suggestion, siblings alphabetically
    assert.deepEqual(keys(suggested), [])
    assert.deepEqual(keys(rest), ['anthropic/sonnet', 'openai/mini'])
    const all = new Set(models.map((m) => `${m.provider}/${m.id}`))
    const none = rankFallbacks(models, undefined, all)
    assert.deepEqual([...none.suggested, ...none.rest], [])
  })
})

describe('costLabel', () => {
  test('prices an uncached resend', () => assert.equal(costLabel(0.5, 61_000), ' (~$0.03, 61k tok uncached)'))
  test('tiny amounts keep precision', () => assert.equal(costLabel(0.1, 20_000), ' (~$0.0020, 20k tok uncached)'))
  test('free models say so', () => assert.equal(costLabel(0, 8_000), ' (free/local, 8k tok uncached)'))
  test('no token count, no label', () => assert.equal(costLabel(3, undefined), ''))
})

describe('isSafetyStop', () => {
  test('provider safety stops, as hosts word them', () => {
    for (const m of [
      // pi, Anthropic `refusal` (stop_details.explanation, or its default)
      'This request was blocked by our safety classifiers, as our systems flagged that it may involve work that could speed up frontier AI development.',
      'The model refused to complete the request',
      // pi, OpenAI-compatible
      'Provider finish_reason: content_filter',
      // opencode error code
      '{"type":"provider.content-filter"}',
      // Gemini
      'Provider finish reason: PROHIBITED_CONTENT',
      'SAFETY',
    ])
      assert.ok(isSafetyStop(m), m)
  })
  test('ordinary errors are not', () => {
    for (const m of [undefined, '', 'connect ECONNREFUSED 127.0.0.1:11434', 'Connection refused', 'HTTP 429 rate limited', 'Provider finish_reason: network_error'])
      assert.ok(!isSafetyStop(m), String(m))
  })
})
