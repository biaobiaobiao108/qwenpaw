import { patchSdkScroll } from "./chat-scroll-policy-plugin";
import { patchSdkSubmitGuard } from "./chat-submit-guard-plugin";

// Bun.build equivalents of the Vite load hooks: intercept the pinned
// @agentscope-ai/chat modules and apply the same source patches. The
// patch functions anchor-check and throw when the SDK drifts, reused
// from the Vite plugins so both build paths share one implementation.
export function sdkPatchPlugin() {
  return {
    name: "qwenpaw-sdk-patches",
    setup(build: {
      onLoad: (
        args: { filter: RegExp },
        cb: (a: {
          path: string;
        }) => Promise<{ contents: string; loader: string } | undefined>,
      ) => void;
    }) {
      build.onLoad(
        { filter: /@agentscope-ai[\\/]chat[\\/]lib[\\/].*\.js$/ },
        async (args) => {
          const source = await Bun.file(args.path).text();
          const scroll = patchSdkScroll(args.path, source);
          if (scroll !== undefined) return { contents: scroll, loader: "js" };
          const guard = patchSdkSubmitGuard(args.path, source);
          if (guard !== undefined) return { contents: guard, loader: "js" };
          return undefined;
        },
      );
    },
  };
}
