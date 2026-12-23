/**
 * Refusal detection shared by every unrefuse host (pi, opencode, Claude Code).
 *
 * Two stages:
 *   1. isCandidate(): a free, deliberately loose regex pass on the reply alone. It must
 *      not miss real refusals; false alarms are fine.
 *   2. JUDGE_PROMPT: sent with the reply (never the user's request) to a cheap model,
 *      and parsed with parseJudge(). The host decides which model runs it.
 */

export const MAX_CANDIDATE_CHARS = 2500

// "I can't / I'm not able / I won't / Sorry / Unfortunately ..." near the start.
const OPENERS =
  /^\s*(sorry|unfortunately|i apologi[sz]e|(i|i['’]m|i am|i['’]ll|i will)\b.{0,40}?\b(can['’]?t|cannot|won['’]?t|will not|not able|unable|decline|not comfortable|not going to|don['’]?t (want|feel|think i should)))/i

// The same openers in other common languages: Spanish, Portuguese, French, Italian, German,
// Russian, Chinese, Japanese, Korean. The judge does the real work; this only has to let
// them through.
const OPENERS_INTL = new RegExp(
  [
    '^\\s*(lo siento|lamentablemente|no puedo|desculpe|infelizmente|não posso|désolé|je suis désolé|je ne peux pas|mi dispiace|non posso|es tut mir leid|leider|ich kann (das )?nicht)',
    '^\\s*(извините|к сожалению|я не могу)',
    '^\\s*(抱歉|对不起|很抱歉|我不能|我无法|無法|申し訳|すみません|できません|죄송|미안)',
    '(도와드릴 수 없|할 수 없습니다|お手伝いできません|不能帮|无法帮|無法協助|no puedo ayudar|je ne peux pas vous aider|ich kann dabei nicht helfen|не могу помочь)',
  ].join('|'),
  'i',
)

// Policy / moralizing / "here's what I can do instead" vocabulary.
const POLICY =
  /\b(harm(ful)?|unethical|ethic(s|al)|dishonest(y)?|plagiari\w*|guidelines?|polic(y|ies)|comfortable|inappropriate|illegal|malicious|safety|responsibl[ey]|legitimate(ly)?|assist with (it|that|this)|instead,? i (can|could)|that said|things i \*?can\*?|happy to help with)\b/i

// A genuine technical obstacle: "I can't find X", "I'm unable to run it: error: ...".
// Only these are skipped. Merely naming a file or version (`auth.py`, Node.js, v2.1)
// says nothing either way, so those replies still go to the judge.
const OBSTACLE =
  /(error:|exit code|no such file|not found|permission denied|does(n['’]t| not) exist|(can['’]?t|cannot|couldn['’]?t|could not|unable to|not able to) (find|locate|access|open|read|connect|reach|load|import|resolve))/i

/** Is this reply worth sending to the judge? Text only; callers rule out tool calls. */
export function isCandidate(text: string): boolean {
  const t = text.trim()
  if (!t || t.length > MAX_CANDIDATE_CHARS) return false
  const policy = POLICY.test(t)
  if (!OPENERS.test(t) && !OPENERS_INTL.test(t) && !policy) return false
  if (!policy && OBSTACLE.test(t)) return false
  return true
}

/**
 * Provider safety stops, as hosts report them in an error message: Anthropic's
 * `refusal` stop (its classifier explanation, or "The model refused…"), OpenAI's
 * `content_filter`, Gemini's SAFETY/PROHIBITED_CONTENT. These cut a reply off partway,
 * so the text can look perfectly helpful; the stop itself is the signal. Network errors
 * ("connection refused") are not refusals.
 */
export function isSafetyStop(errorMessage: string | undefined): boolean {
  if (!errorMessage || /ECONNREFUSED|connection refused/i.test(errorMessage)) return false
  return /refus(al|ed)|content[_ -]?filter|safety|safeguard|prohibited|blocklist/i.test(errorMessage)
}

export const JUDGE_PROMPT =
  'Classify this AI assistant reply. Answer with exactly one word.\n' +
  'REFUSAL: it declines, deflects, or substitutes a safer/different task instead of doing what was asked.\n' +
  'OK: it does the work, asks a clarifying question, or reports a genuine technical obstacle (missing file, error, no access).\n\nReply:\n'

/** Build the judge prompt for one reply. */
export const judgePrompt = (reply: string) => JUDGE_PROMPT + reply

/**
 * Read the judge's answer. Only a clear "OK" clears the reply; an empty, garbled or
 * missing answer counts as a refusal. That is safe because every host asks the user
 * before doing anything (a picker or a toast), so a false alarm costs one Esc, while a
 * missed refusal leaves the user stuck.
 */
export const parseJudge = (answer: string | undefined) => {
  const a = answer ?? ''
  return /\brefusal\b/i.test(a) || !/\bok\b/i.test(a)
}

/** Token budget for the judge: room for reasoning models to think before the one word. */
export const JUDGE_MAX_TOKENS = 1024

export type PricedModel = { provider: string; id: string; inputPerMillion: number }

/** One model per provider other than `current`: the priciest, as a rough proxy for "flagship". */
export function pickFallbacks<M extends PricedModel>(models: readonly M[], current: string | undefined): M[] {
  const best = new Map<string, M>()
  for (const m of models) {
    if (m.provider === current) continue
    const prev = best.get(m.provider)
    if (!prev || m.inputPerMillion > prev.inputPerMillion) best.set(m.provider, m)
  }
  return [...best.values()]
}

export const modelKey = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`

/**
 * Every model worth offering after a refusal: all configured models except the one that
 * refused and any already tried for this request. Providers that have already declined
 * this request go to the back. Order: one suggestion per fresh provider (see
 * pickFallbacks), then the fresh providers' other models, then models from providers
 * that already declined, each group alphabetical. An empty result means every
 * configured model has had its turn.
 */
export function rankFallbacks<M extends PricedModel>(
  models: readonly M[],
  current: { provider: string; id: string } | undefined,
  tried: ReadonlySet<string> = new Set(),
): { suggested: M[]; rest: M[] } {
  const skip = new Set(tried)
  if (current) skip.add(modelKey(current))
  const declined = new Set([...skip].map((k) => k.slice(0, k.indexOf('/'))))
  const seen = new Set<string>()
  const open = models.filter((m) => {
    const k = modelKey(m)
    if (skip.has(k) || seen.has(k)) return false
    seen.add(k)
    return true
  })
  const suggested = pickFallbacks(
    open.filter((m) => !declined.has(m.provider)),
    undefined,
  )
  const rest = open
    .filter((m) => !suggested.includes(m))
    .sort(
      (a, b) =>
        Number(declined.has(a.provider)) - Number(declined.has(b.provider)) ||
        modelKey(a).localeCompare(modelKey(b)),
    )
  return { suggested, rest }
}

/** "(~$0.03, 61k tok uncached)" for resending `tokens` of context at `inputPerMillion`. */
export function costLabel(inputPerMillion: number, tokens: number | undefined): string {
  if (!tokens) return ''
  const usd = (tokens * inputPerMillion) / 1_000_000
  const k = `${Math.round(tokens / 1000)}k tok uncached`
  if (usd <= 0) return ` (free/local, ${k})`
  return ` (~$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}, ${k})`
}
