import { Plugin } from "@opencode/plugin"
import { createSupervisor, fableToolHook, type CtxLike } from "./supervisor.ts"

export default Plugin.define({
  id: "frood.session-supervisor",
  async setup(ctx) {
    const supervisor = createSupervisor(ctx as unknown as CtxLike, {
      idleMin: 6,
    })
    const teardown = supervisor.setup()

    // Fable gate for direct `subagent` tool calls: deny Fable without a deterministic exception.
    const fableDispose = fableToolHook(ctx as unknown as CtxLike)

    return async () => {
      if (fableDispose?.dispose) fableDispose.dispose()
      await teardown()
    }
  },
})
