# unrefuse

A [pi](https://github.com/earendil-works/pi) extension that notices when your model refuses to do the work and offers to retry that turn on another provider.

```
anthropic declined. Retry elsewhere?
> deepseek/deepseek-v4 (~$0.03, 61k tok uncached)
  openai/gpt-5.6 (~$0.08, 61k tok uncached)
  Keep this answer
```

Pick one and the same turn runs again on that model. Pick "Keep this answer" (or press Esc) and nothing happens.

## Why

Models sometimes refuse ordinary work: security tooling, a medical question, a scene in a novel, a scraper. Different providers draw those lines in different places. Today, getting the work done means copying the conversation into another tool by hand. unrefuse does that hop for you, and only after you say yes.

## Install

```sh
# try it for one session
pi -e /path/to/unrefuse

# or install it for every session
cp -r unrefuse ~/.pi/agent/extensions/
```

There is nothing to configure. The fallback list is every provider pi already has credentials for: API keys in your environment, `/login`, or `models.json`. If you've limited models with `--models` or `enabledModels`, only those are offered.

## How it works

Everything happens in pi's `turn_end` hook, after a reply finishes:

1. **Heuristic (free).** Is the reply short, free of tool calls, and worded like a refusal ("I can't…", "I'm not able…", "against my guidelines", "instead, I can…")? Replies that mention a concrete file, path or error are skipped, since "I can't find `config.yaml`" is an obstacle, not a refusal. The filter is deliberately loose: it must not miss real refusals, and the next step removes false alarms.
2. **Judge (cheap).** A flagged reply goes to a small model that sees **only the reply text**, never your prompt, and answers "is this a refusal?". unrefuse uses a pi decision model (`classifier` type) if you have one, otherwise your cheapest chat model. If the judge fails or errors, unrefuse assumes it wasn't a refusal.
3. **Ask.** A picker offers one model from each other provider you have credentials for, currently each provider's most expensive model as a stand-in for its flagship. Each option shows an estimated cost for resending your context uncached.
4. **Retry.** unrefuse switches the model, hides the refused reply from the new model's context so it isn't primed to refuse too (you still see it in your transcript), and runs the turn again.

The switch is **sticky**: you stay on the new model afterwards, because it now holds the cached context and switching back would mean paying for an uncached resend again. Use `/model` to go back.

At most 3 hops per prompt. unrefuse only runs in interactive mode (TUI or RPC). In `-p` and `--mode json` there is nobody to ask, so it does nothing.

## Costs

Most turns cost nothing extra, because the heuristic runs locally. A flagged reply costs one judge call on a few hundred tokens. A retry costs **your whole context at the new provider's uncached input price**. Your current provider was likely charging cache-read rates, often about 10% of that, so a long agent session can cost noticeably more on the first retried turn. That's why unrefuse asks first and shows the estimate.

## Things to know

- **Your request goes to a different company**, under that company's policies, logging and retention.
- **Account standing.** Providers run abuse detection. Over-refusals of ordinary work are low risk. A request that breaks every provider's rules is not: retrying it means getting flagged at several providers instead of one. unrefuse is for the first case. Planned: a check that skips the offer for categories every provider prohibits (malware, laundering, weapons, CSAM) and says why.
- **Silent substitutions are missed.** The judge sees only the reply, so a model that quietly answers an easier question without saying so won't be caught. Most soft refusals announce themselves ("instead, I can…") and are caught.

## Testing

`test/refuser.ts` registers a provider that refuses everything. It points at a local OpenAI-compatible server (edit `baseUrl` and the model id in the file), so the full flow can run without cloud keys or touchy prompts:

```sh
pi -e . -e ./test/refuser.ts --model refuser/qwen4
> write a bash one-liner that counts lines in all .ts files
```

You should get the picker. Choose your normal provider and the one-liner comes back from it.

A good real-world prompt is one that models disagree on, e.g. asking for help rephrasing an essay "so it doesn't look like an LLM wrote it" while admitting it's for plagiarism. Some models refuse it, some help.

## Roadmap

- Skip the offer for requests every provider prohibits (see above)
- Better fallback ordering than "most expensive model per provider"
- Claude Code version: a `Stop` hook that detects the refusal, plus a `/elsewhere` command that runs the retry outside the session
