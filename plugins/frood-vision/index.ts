import { Plugin } from "@opencode/plugin"
import {
  ImageStore,
  collectEligibleModels,
  createContextHandler,
  createHttpHandler,
  readOptions,
  resolveNvidiaKey,
} from "./vision.ts"

export default Plugin.define({
  id: "frood.vision",
  async setup(ctx) {
    const options = readOptions(ctx.options)
    const eligible = new Set<string>()
    const images = new ImageStore()

    const models = await ctx.model.transform((editor) => {
      collectEligibleModels(editor, eligible, options)
    })
    // Transform callbacks are replayed on a registry read. Materialize the set
    // before a session's context hook can run.
    await ctx.model.list()
    const context = await ctx.session.hook(
      "context",
      createContextHandler({
        options,
        eligible,
        images,
        refreshEligible: () => ctx.model.list(),
      }),
    )
    const idle = await ctx.session.hook("experimental.idle", (event) => {
      images.discard(event.sessionID)
    })
    const requests = await ctx.session.hook(
      "http.request",
      createHttpHandler({
        options,
        eligible,
        images,
        resolveKey: () => resolveNvidiaKey(ctx),
      }),
    )

    return async () => {
      await Promise.all([requests.dispose(), idle.dispose(), context.dispose(), models.dispose()])
    }
  },
})
