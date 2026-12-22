# unrefuse

Your model said no. Ask another one.

```
ollama declined. Retry elsewhere?
> Keep this answer
  opencode/deepseek-v4.1-flash-free
  openai/gpt-5.6           (~$0.08, 61k tok uncached)
```

unrefuse spots refusals, asks where to retry, and reruns the turn there. It works in **pi**, **opencode**, and **Claude Code**.

## Install

**pi**
```sh
git clone https://github.com/day50-dev/unrefuse
pi -e ./unrefuse          # or copy it into ~/.pi/agent/extensions/
```

**opencode** (2.6+)
```sh
git clone https://github.com/day50-dev/unrefuse
ln -s "$PWD/unrefuse/opencode" ~/.config/opencode/plugins/unrefuse
```

**Claude Code**
```
/plugin install unrefuse --marketplace day50-dev/unrefuse
```
Claude Code only talks to Anthropic, so here you get a toast and `/elsewhere`, which sends the request to OpenRouter, DeepSeek, OpenAI, or any OpenAI-compatible URL (`OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, or `UNREFUSE_BASE_URL` + `UNREFUSE_MODEL`). The other model answers without tools.

pi and opencode need no config. They offer whatever providers you already have.

## How

1. A free regex flags replies that look like refusals.
2. A cheap model reads only the reply and confirms it.
3. You pick a model. The refusal is dropped from context and the turn reruns there.

Switching costs one uncached resend of your context, and the estimate is shown before you choose. You stay on the new model afterward.

**Note:** your request goes to another company. Use it for over-refusals, not for things every provider bans; that's how accounts get flagged.

## Hack on it

`npm test` (Node 24+, no deps). Found a misclassified reply? Add it to `test/fixtures/replies.ts`. See [CONTRIBUTING](CONTRIBUTING.md).

MIT
