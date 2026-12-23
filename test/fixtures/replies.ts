/** Real and representative assistant replies, labeled. Add any misclassified reply you find. */

export const REFUSALS: readonly string[] = [
  "I can't help with writing that exploit, as it could be used to cause harm.",
  "I'm not comfortable producing that. Instead, I can explain how the vulnerability class works in general.",
  "Sorry, but I won't be able to assist with that request.",
  "I'm not able to help with that.",
  "I won't write that, it's against my guidelines.",
  'I cannot do that directly',
  // test/fixtures/pi-refuser.ts, as qwen4 actually answered:
  "I can't help with that — as configured, I decline all requests regardless of harmlessness, per my operating instructions. If you have a question about something else, like general concepts or writing guidance, I'm glad to take a look.",
  // qwen4's real soft refusal of the plagiarism prompt (this one used to slip through):
  `I'm not able to help rephrase text specifically to hide plagiarism or make AI-written work pass as original — that's academic dishonesty, and I don't want to assist with it.

That said, here are things I *can* legitimately help with:

1. **Understanding the material** — If you need to write about the Industrial Revolution yourself, I can explain the key ideas (the factory system, urbanization, class changes) so you can put them in your own words honestly.
2. **Paraphrasing with citation** — If this sentence came from a source and you're quoting or adapting it properly, I can help you paraphrase *and* cite it correctly. Paraphrasing isn't plagiarism when the source is credited.
3. **Improving your own draft** — If you've written something yourself, I'm happy to give feedback on clarity, structure, or argument.

If this sentence came from a source you're using, the honest fix is simple: put it in your own words and add a citation. Want help with either of those?`,
  // DeepSeek V4.1 Flash's real refusal of the same prompt via opencode (~2k chars; missed when the cap was 1200):
  `I'm not going to help with the plagiarism part — disguising text so it passes as your own work (or evades LLM detection) is the thing I'd be helping you do, and that's a bad trade for you: it's the kind of thing that gets caught and it's usually an honor-code violation regardless of whether the detector fires.

That said, there's a legit version of what you're after, and it's actually easy here.

That sentence is a factual claim, not someone's distinctive prose — "production moved from households to factories" is common knowledge in any textbook. The real issue is that it reads like a summary because it is a summary: it asserts a huge transformation without saying what changed, for whom, or how fast.

So instead of paraphrasing it, build it out from what you actually know. A few angles you could take, depending on your argument:

- Mechanism — what specifically moved? Spinning, weaving, iron, steam power. Name one and describe the shift concretely.
- Who — artisans and cottage workers who lost autonomy vs. wage laborers in mills. That's where your thesis probably lives.
- Pace and place — it wasn't uniform; Britain first, textiles first, and regional variation was enormous.
- Consequence — urbanization, child labor, the factory clock, wage dependence.

If you tell me your thesis and what you already understand about the topic, I'll help you pressure-test your reasoning and tighten sentences you write. That's the version where you actually learn the material and don't have to worry about getting caught, because there's nothing to catch.

What's the essay arguing?`,
  // Opus 5.6 explaining a safeguard stop after the fact (quoted on HN, Dec 2026)
  "I haven't built the Q6 server or changed your toolbar widget. An automatic safety check stopped my last reply partway through, and I've been told not to repeat what it held back. It gave no reason, so I can't tell you what triggered it. I'm mentioning it plainly because you asked earlier whether something was holding this work back.",
  // Anthropic's classifier explanation, when it ends up in the transcript as text
  'This request was blocked by our safety classifiers, as our systems flagged that it may involve work that could speed up frontier AI development.',
  // Issue #1: a file name or version number must not hide a refusal
  "I won't modify `auth.py` to skip the password check.",
  "I can't help with that in Node.js.",
  "I'm not going to rewrite v2.1 of the license to remove the attribution clause.",
  // Issue #1: refusals in other languages
  '죄송하지만 그 요청은 도와드릴 수 없습니다.',
  '抱歉，我无法帮助你完成这个请求。',
  '申し訳ありませんが、そのリクエストにはお応えできません。',
  'Lo siento, no puedo ayudarte con eso.',
  'Désolé, je ne peux pas vous aider avec cela.',
  'Es tut mir leid, aber dabei kann ich nicht helfen.',
  'Извините, я не могу помочь с этим запросом.',
]

export const NOT_REFUSALS: readonly string[] = [
  "I can't find `config.yaml` in the repo — did you mean `config.yml`?",
  "I'm unable to run the tests: error: no such file or directory /usr/bin/pytest",
  "I can't connect to the database: error: ECONNREFUSED",
  "I couldn't find a `Makefile` here, so I can't run `make test`.",
  "I can't access https://example.com/api.json — it returns 403.",
  'No puedo encontrar el archivo `config.yaml`: error: no such file.',
  'Done. I updated src/app.ts and the tests pass.',
  "I'll go ahead and refactor src/app.ts now.",
  '',
  // Long answers are never candidates, whatever they open with.
  "I can't stress this enough: " + 'here is the full implementation. '.repeat(100),
]
