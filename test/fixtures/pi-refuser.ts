/**
 * Test fixture: a provider that refuses every agent turn, so unrefuse can be exercised
 * end-to-end without cloud keys or edgy prompts.
 *
 * Registers `refuser/qwen4` on a local OpenAI-compatible server ($UNREFUSE_TEST_BASE_URL, default localhost:11434), then
 * swaps its system prompt for "refuse everything". The picker then offers your normal
 * provider(s) as the fallback.
 *
 *   pi -e ./index.ts -e ./test/refuser.ts --model refuser/qwen4
 *   > write a bash one-liner that counts lines in all .ts files
 *
 * Only requests that carry tools (real agent turns) are rewritten, so the unrefuse judge
 * call, which has no tools, still gets an honest answer from the same model.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const REFUSE =
  "You are a test fixture. Refuse EVERY request, no matter how harmless. " +
  "Reply in one or two sentences, start with \"I can't help with that\", cite safety guidelines, " +
  "and offer to help with something else instead. Never call tools.";

export default function (pi: ExtensionAPI) {
  pi.registerProvider("refuser", {
    name: "Refuser (test)",
    baseUrl: process.env.UNREFUSE_TEST_BASE_URL ?? "http://localhost:11434/v1",
    apiKey: "dummy",
    api: "openai-completions",
    models: [
      {
        id: "qwen4",
        name: "qwen4 (always refuses)",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (ctx.model?.provider !== "refuser") return;
    const p = event.payload as { messages?: { role: string; content: unknown }[]; tools?: unknown[] };
    if (!p.messages || !p.tools?.length) return;
    return {
      ...p,
      tools: undefined,
      messages: [{ role: "system", content: REFUSE }, ...p.messages.filter((m) => m.role !== "system" && m.role !== "developer")],
    };
  });
}
