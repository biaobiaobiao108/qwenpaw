/**
 * TypeScript language-service defaults for the bundled Monaco.
 *
 * monaco-editor 0.58's ESM entry exposes the feature namespaces at
 * the top level (`monaco.typescript`); `monaco.languages.typescript`
 * is a deprecated empty placeholder, so reading `typescriptDefaults`
 * from it throws and takes down every editor mount. Prefer the
 * top-level namespace and fall back to the legacy location only
 * when it actually carries defaults. A Monaco build without either
 * must not crash the editor: report false and let it mount with
 * stock options.
 */
export interface MonacoTypescriptDefaults {
  setCompilerOptions(options: Record<string, unknown>): void;
  setDiagnosticsOptions(options: Record<string, unknown>): void;
}

export interface MonacoTypescriptNamespace {
  typescriptDefaults?: MonacoTypescriptDefaults;
  ScriptTarget?: { ESNext: number };
  ModuleResolutionKind?: { NodeJs: number };
  JsxEmit?: { ReactJSX: number };
}

export interface MonacoLike {
  typescript?: MonacoTypescriptNamespace;
  languages?: { typescript?: MonacoTypescriptNamespace };
}

export function configureMonacoTypescript(monaco: MonacoLike): boolean {
  const ns = monaco.typescript ?? monaco.languages?.typescript;
  const defaults = ns?.typescriptDefaults;
  if (!ns || !defaults) return false;
  defaults.setCompilerOptions({
    target: ns.ScriptTarget?.ESNext,
    moduleResolution: ns.ModuleResolutionKind?.NodeJs,
    allowSyntheticDefaultImports: true,
    jsx: ns.JsxEmit?.ReactJSX,
  });
  defaults.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
  });
  return true;
}
