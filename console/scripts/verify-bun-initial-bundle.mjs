import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkInitialBundle,
  measureInitialBundle,
} from "./bun-initial-bundle.mjs";

const outputDirectory =
  process.argv[2] ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const MiB = 1024 * 1024;
// Budgets set from the measured post-split baseline (initial raw
// 0.322 MiB / Brotli 0.082 MiB): entry-graph styles only in the linked
// stylesheet; lazy page styles ride JS injection (bun-less-plugin).
// ~50% headroom so ordinary shell growth does not trip the gate.
const budgets = {
  rawBytes: 0.5 * MiB,
  brotliBytes: 0.15 * MiB,
  chunkRawBytes: 0.35 * MiB,
  chunkBrotliBytes: 0.12 * MiB,
  lazyOnly: ["editor-vendor", "charts-vendor"],
};
const report = await measureInitialBundle(outputDirectory);
const javaScript = report.assets.filter((asset) => asset.file.endsWith(".js"));
const toMiB = (bytes) => (bytes / MiB).toFixed(3);
console.table(
  report.assets.map((asset) => ({
    asset: asset.file,
    "raw MiB": toMiB(asset.rawBytes),
    "Brotli MiB": toMiB(asset.brotliBytes),
    compression: asset.compressed ? "Brotli" : "raw fallback",
  })),
);
console.table([
  {
    budget: "Initial raw",
    "used MiB": toMiB(report.rawBytes),
    "limit MiB": toMiB(budgets.rawBytes),
  },
  {
    budget: "Initial Brotli",
    "used MiB": toMiB(report.brotliBytes),
    "limit MiB": toMiB(budgets.brotliBytes),
  },
  {
    budget: "Each initial JS raw",
    "used MiB": toMiB(Math.max(...javaScript.map((asset) => asset.rawBytes))),
    "limit MiB": toMiB(budgets.chunkRawBytes),
  },
  {
    budget: "Each initial JS Brotli",
    "used MiB": toMiB(
      Math.max(...javaScript.map((asset) => asset.brotliBytes)),
    ),
    "limit MiB": toMiB(budgets.chunkBrotliBytes),
  },
]);
console.log(
  `Initial bundle: ${toMiB(report.rawBytes)} MiB raw, ` +
    `${toMiB(report.brotliBytes)} MiB Brotli across ${
      report.assets.length
    } assets.`,
);
const failures = checkInitialBundle(report, budgets);
if (failures.length > 0) throw new Error(failures.join("\n"));
