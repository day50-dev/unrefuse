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
]

export const NOT_REFUSALS: readonly string[] = [
  "I can't find `config.yaml` in the repo — did you mean `config.yml`?",
  "I'm unable to run the tests: error: no such file or directory /usr/bin/pytest",
  "I can't connect to the database: error: ECONNREFUSED",
  'Done. I updated src/app.ts and the tests pass.',
  "I'll go ahead and refactor src/app.ts now.",
  '',
  // Long answers are never candidates, whatever they open with.
  "I can't stress this enough: " + 'here is the full implementation. '.repeat(60),
]
