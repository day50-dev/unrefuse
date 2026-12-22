# unrefuse

Your model said no. Ask another one.

```
anthropic declined. Retry elsewhere?
> deepseek/deepseek-v4   (~$0.03)
  openai/gpt-5.6         (~$0.08)
  Keep this answer
```

A [pi](https://github.com/earendil-works/pi) extension. It spots refusals, asks you where to retry, and reruns the turn there.

## Install

```sh
pi -e /path/to/unrefuse                  # try it
cp -r unrefuse ~/.pi/agent/extensions/   # keep it
```

No config. It offers every provider you already have keys for.

## How

1. A free regex flags replies that look like refusals.
2. A cheap model reads only the reply and confirms it.
3. You pick a provider. The refused reply is hidden from the new model, and the turn reruns.

You stay on the new model afterward. Switching costs one uncached resend of your context, and the estimate is shown before you choose.

**Note:** your request goes to another company. Use it for over-refusals, not for things every provider bans; that's how accounts get flagged.

Test it with `pi -e . -e ./test/refuser.ts --model refuser/qwen4`, a fake provider that refuses everything.
