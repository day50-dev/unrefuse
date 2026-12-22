# unrefuse

![unrefuse in pi: the local model refuses, unrefuse offers OpenRouter, and Mistral answers](docs/demo.gif)

Your model said no. Ask another one.

unrefuse spots refusals, asks where to retry, and reruns the turn there. It works in **pi**, **opencode**, and **Claude Code**.

## Install

**pi**
```sh
pi install git:github.com/day50-dev/unrefuse
```

**opencode** (2.6+)
```sh
opencode plugin add github:day50-dev/unrefuse
```

**Claude Code**
```sh
claude plugin install unrefuse --marketplace day50-dev/unrefuse
```

Claude Code only talks to Anthropic, so here you get a toast and `/elsewhere`, which sends the request to OpenRouter, DeepSeek, OpenAI, or any OpenAI-compatible URL (`OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, or `UNREFUSE_BASE_URL` + `UNREFUSE_MODEL`). The other model answers without tools. `/elsewhere openrouter/qwen/qwen3-coder` picks a model.

pi and opencode need no config. They offer every model you already have.

## How

1. A free regex flags replies that look like refusals.
2. A cheap model reads only the reply and confirms it.
3. You pick a model. The refusal is dropped from context and the turn reruns there.
4. Refused again? You're asked again, with the next model up. It keeps going until one answers or every model has had a turn, and it never retries a model.

Switching costs one uncached resend of your context, and the estimate is shown before you choose. You stay on the new model afterward.

## Autopilot

Set `UNREFUSE_AUTO=1`, or pick **Don't ask again** in the picker (`/elsewhere auto` in Claude Code). Refusals then switch on their own, down the list, until something answers.

**Note:** your request goes to another company. Use it for over-refusals, not for things every provider bans; that's how accounts get flagged.

## Notes

`npm test` (Node 24+, no deps). Found a misclassified reply? Add it to `test/fixtures/replies.ts`. See [CONTRIBUTING](CONTRIBUTING.md).

Please check out my open source project for learning complex ideas at https://saseo.app if you get a chance. Free tokens, free access, no telemetry and no signup needed. Thanks.

MIT
