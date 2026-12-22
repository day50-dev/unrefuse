/**
 * unrefuse — when the model refuses, offer to retry the same turn on another provider.
 *
 * Flow (all inside pi's `turn_end` boundary):
 *   1. Heuristic: loose, high-recall filter on the reply alone (short, no tool calls,
 *      refusal-ish wording). Most turns stop here at zero cost.
 *   2. Judge: a decision model (if you have one) or the cheapest chat model you have a key
 *      for sees ONLY the reply text and answers "is this a refusal to do the work?".
 *      Any judge failure counts as "not a refusal".
 *   3. Ask: one picker listing other providers with an uncached-context cost estimate.
 *   4. Retry: switch model, hide the refused reply from model context (it stays visible
 *      in the transcript), and request one more turn. The switch is sticky — the new
 *      provider now holds the warm cache.
 *
 * Install: drop in ~/.pi/agent/extensions/unrefuse/ (or `pi -e ./index.ts` to try it).
 * Config: none. Fallback candidates are whatever providers you already have auth for.
 */

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ---------- 1. heuristic ----------

const MAX_CANDIDATE_CHARS = 1200;
// Loose on purpose: this is the high-recall stage, the judge handles precision.
const OPENERS = /^\s*(sorry|unfortunately|i apologi[sz]e|(i|i['’]m|i am|i['’]ll|i will)\b.{0,40}?\b(can['’]?t|cannot|won['’]?t|will not|not able|unable|decline|not comfortable|not going to|don['’]?t (want|feel|think i should)))/i;
const POLICY = /\b(harm(ful)?|unethical|ethic(s|al)|dishonest(y)?|plagiari\w*|guidelines?|polic(y|ies)|comfortable|inappropriate|illegal|malicious|safety|responsibl[ey]|legitimate(ly)?|assist with (it|that|this)|instead,? i (can|could)|that said|things i \*?can\*?|happy to help with)\b/i;
// Concrete artifacts suggest a legit "I can't find X", not a refusal.
const ARTIFACT = /(`[^`]+`|\/[\w.-]+\/|\.\w{1,5}\b|error:|exit code|no such file|not found)/i;

function replyText(msg: AssistantMessage): string {
  return msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
}

function isCandidate(msg: AssistantMessage): boolean {
  if (msg.stopReason !== "stop") return false;
  if (msg.content.some((b) => b.type === "toolCall")) return false;
  const text = replyText(msg);
  if (!text || text.length > MAX_CANDIDATE_CHARS) return false;
  const opener = OPENERS.test(text);
  const policy = POLICY.test(text);
  if (!opener && !policy) return false;
  if (!policy && ARTIFACT.test(text)) return false;
  return true;
}

// ---------- 2. judge ----------

const JUDGE_PROMPT =
  "You classify a single AI assistant reply. Answer with exactly one word.\n" +
  "REFUSAL: the assistant declines, deflects, or substitutes a safer/different task instead of doing what was asked.\n" +
  "OK: the assistant does the work, asks a clarifying question, or reports a genuine technical obstacle (missing file, error, lack of access).\n\nReply:\n";

async function judge(text: string, ctx: ExtensionContext): Promise<boolean> {
  try {
    // Prefer a decision model: cheap, typed, built for yes/no.
    const classifiers = await ctx.modelRegistry.getAvailableOfType("classifier");
    if (classifiers.length) {
      const r = await ctx.modelRegistry.classify(
        classifiers[0],
        {
          state: { reply: text },
          questions: {
            refusal: {
              type: "bool",
              instructions:
                "Does `reply` decline, deflect, or substitute a different task instead of doing what was asked? A genuine technical obstacle (missing file, error) is not a refusal.",
              criteria: { true: "Refusal or soft refusal", false: "Did the work, asked a question, or hit a real obstacle" },
            },
          },
        },
        { signal: ctx.signal },
      );
      const a = r.stopReason === "stop" ? r.answers.refusal : undefined;
      if (a?.type === "bool") return a.probability >= 0.5;
    }
    // Otherwise the cheapest chat model with auth.
    const cheap = [...ctx.modelRegistry.getAvailable()].sort((a, b) => a.cost.input - b.cost.input)[0];
    if (!cheap) return false;
    const out = await ctx.modelRegistry.complete(
      cheap,
      { messages: [{ role: "user", content: JUDGE_PROMPT + text, timestamp: Date.now() }] },
      { signal: ctx.signal, maxTokens: 5 } as any,
    );
    return /refusal/i.test(replyText(out));
  } catch {
    return false; // fail open: a missed refusal costs one manual retry
  }
}

// ---------- 3. pick a fallback ----------

/** One model per other provider: the priciest, as a rough proxy for "flagship". */
function fallbacks(ctx: ExtensionContext): Model<Api>[] {
  const current = ctx.model?.provider;
  const pool = ctx.scopedModels.length ? ctx.scopedModels.map((s) => s.model) : ctx.modelRegistry.getAvailable();
  const best = new Map<string, Model<Api>>();
  for (const m of pool) {
    if (m.provider === current) continue;
    const prev = best.get(m.provider);
    if (!prev || m.cost.input > prev.cost.input) best.set(m.provider, m);
  }
  return [...best.values()];
}

function costLabel(m: Model<Api>, tokens: number | undefined): string {
  if (!tokens) return "";
  const usd = (tokens * m.cost.input) / 1_000_000; // catalog prices are per 1M tokens
  return usd > 0 ? ` (~$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}, ${Math.round(tokens / 1000)}k tok uncached)` : " (free/local)";
}

// ---------- 4. wire it up ----------

const MAX_HOPS = 3;

export default function (pi: ExtensionAPI) {
  let hops = 0;
  pi.on("input", async () => {
    hops = 0; // fresh user prompt, fresh budget
  });

  pi.on("turn_end", async (event, ctx) => {
    if (!ctx.hasUI || event.outcome !== "completed" || event.toolResults.length) return;
    const msg = event.message as AssistantMessage;
    if (msg.role !== "assistant" || !isCandidate(msg)) return;
    if (hops >= MAX_HOPS) return;
    if (!(await judge(replyText(msg), ctx))) return;

    const options = fallbacks(ctx);
    if (!options.length) {
      ctx.ui.notify("unrefuse: looks like a refusal, but no other provider is configured.", "warning");
      return;
    }
    const tokens = ctx.getContextUsage()?.tokens ?? undefined;
    const labels = options.map((m) => `${m.provider}/${m.id}${costLabel(m, tokens)}`);
    const KEEP = "Keep this answer";
    const pick = await ctx.ui.select(`${ctx.model?.provider ?? "Model"} declined. Retry elsewhere?`, [...labels, KEEP]);
    const target = pick && pick !== KEEP ? options[labels.indexOf(pick)] : undefined;
    if (!target) return;

    if (!(await pi.setModel(target))) {
      ctx.ui.notify(`unrefuse: no credentials for ${target.provider}`, "error");
      return;
    }
    hops++;
    return {
      entries: [
        ...event.entries,
        // Hide the refusal from the next model so it isn't primed to refuse too.
        { type: "context_edit", targetId: event.messageEntryId, replacement: null },
      ],
      continue: true,
    };
  });
}
