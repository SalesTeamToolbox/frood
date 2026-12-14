import { Plugin } from "@opencode/plugin"
import { createSupervisor, fableToolHook, type CtxLike } from "./supervisor.ts"

export default Plugin.define({
  id: "frood.session-supervisor",
  async setup(ctx) {
    const supervisor = createSupervisor(ctx as unknown as CtxLike, {
      idleMin: 6,
    })
    const teardown = await supervisor.setup()

    // Fable gate for direct `subagent` calls: deny Fable without a deterministic exception.
    // Registration is async; capture the registration object for disposal.
    const fableReg = fableToolHook(ctx as unknown as CtxLike)

    return async () => {
      // Dispose the Fable registration and the supervisor's registrations in parallel;
      // await each disposal so none are stacked or leaked.
      await Promise.all([
        fableReg?.dispose ? Promise.resolve(fableReg.dispose()) : Promise.resolve(),
        teardown(),
      ])
    }
  },
})
