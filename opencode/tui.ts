// opencode loads this file as the plugin's TUI part. Logic lives in ./unrefuse.ts.
import { Plugin } from '@opencode/plugin/tui'
import { setup, type Ctx } from './unrefuse.ts'

export default Plugin.define({ id: 'unrefuse', setup: (ctx) => setup(ctx as unknown as Ctx) })
