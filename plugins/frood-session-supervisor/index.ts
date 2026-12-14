import { Plugin } from "@opencode/plugin"
import { createSupervisor, type CtxLike } from "./supervisor.ts"

// The supervisor registers every hook exactly once inside setup(): the Fable `execute.before` gate, the
// `retry` decision hook, the event subscription, reconciliation and the watchdog. index.ts must NOT register
// any of them again — setup() already awaits each async registration, captures its real dispose handle and
// returns a teardown that disposes them all. Registering the Fable gate here a second time (as it used to)
// stacked two handlers and disposed only one.
export default Plugin.define({
  id: "frood.session-supervisor",
  async setup(ctx) {
    const supervisor = createSupervisor(ctx as unknown as CtxLike, {
      idleMin: 6,
    })
    return await supervisor.setup()
  },
})
