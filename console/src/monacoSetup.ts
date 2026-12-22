/**
 * Monaco offline setup.
 *
 * By default `@monaco-editor/react` (via `@monaco-editor/loader`) fetches the
 * Monaco core from the jsDelivr CDN at runtime, which breaks the Coding page
 * file preview/editing in offline / air-gapped environments (issue #6261).
 *
 * Here we:
 *   1. Wire `self.MonacoEnvironment.getWorker` to the locally bundled workers
 *      (local worker bundles under assets/ — no network needed).
 *   2. Point the loader at the locally installed `monaco-editor` package so it
 *      never touches the CDN.
 *
 * This module has side effects and must be imported once, before any Monaco
 * editor mounts (see main.tsx).
 */

import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
// Monaco styles ship through the ESM entry's own CSS imports (bundled
// and injected by the build's css plugin). The prebuilt
// min/vs/editor/editor.main.css subpath is no longer exported by
// monaco-editor >= 0.58 (wildcard exports map it to a missing .js).
import { registerRobotFramework } from "./monaco/robotframework";
// Workers are separate Bun.build entries emitted to assets/*.worker.js
// (see scripts/bun-build.ts); Bun.build does not resolve `?worker`
// imports, so URLs are built from the document base explicitly.
const workerUrl = (file: string) => new URL(`assets/${file}`, document.baseURI);
const editorWorker = () =>
  new Worker(workerUrl("editor.worker.js"), { type: "module" });
const jsonWorker = () =>
  new Worker(workerUrl("json.worker.js"), { type: "module" });
const cssWorker = () =>
  new Worker(workerUrl("css.worker.js"), { type: "module" });
const htmlWorker = () =>
  new Worker(workerUrl("html.worker.js"), { type: "module" });
const tsWorker = () =>
  new Worker(workerUrl("ts.worker.js"), { type: "module" });

self.MonacoEnvironment = {
  // Merge instead of overwrite so any MonacoEnvironment fields set elsewhere
  // (e.g. a future CSP / Trusted Types policy) are preserved.
  ...self.MonacoEnvironment,
  getWorker(_workerId: string, label: string) {
    switch (label) {
      case "json":
        return jsonWorker();
      case "css":
      case "scss":
      case "less":
        return cssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return htmlWorker();
      case "typescript":
      case "javascript":
        return tsWorker();
      default:
        return editorWorker();
    }
  },
};

// Register languages Monaco does not ship built-in.
registerRobotFramework(monaco);

// Use the locally bundled monaco instance instead of loading it from the CDN.
loader.config({ monaco });
