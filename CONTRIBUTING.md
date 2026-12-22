# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Setup

You need Node 24+ (it runs the TypeScript directly). There are no dependencies to install.

```sh
git clone https://github.com/day50-dev/unrefuse
cd unrefuse
npm test
```

## Layout

| Path | What |
|---|---|
| `core/detect.ts` | Refusal heuristic and judge prompt, shared by every host |
| `pi/` | pi extension |
| `opencode/` | opencode 2.6+ TUI plugin (`tui.ts` entry, logic in `unrefuse.ts`) |
| `hooks/`, `.claude-plugin/` | Claude Code plugin (the repo root is the plugin) |
| `test/` | Tests; `test/fixtures/replies.ts` holds labeled sample replies |

## Found a misclassified reply?

That's the most useful contribution. Add the reply to `REFUSALS` or `NOT_REFUSALS` in `test/fixtures/replies.ts`, run `npm test`, then adjust `core/detect.ts` until it passes. The heuristic should err toward flagging, because the judge filters false alarms. A missed refusal is the worse bug.

## Pull requests

- Keep each PR focused on one change.
- Add or update tests for behavior changes.
- Make sure `npm test` passes.
- Don't add dependencies without a good reason. The plugins are meant to stay drop-in.

## Reporting bugs

Open an issue with the host (pi, opencode, or Claude Code) and its version, what you expected, and what happened. If it's a detection bug, include the reply text.

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). By participating, you agree to uphold it.
