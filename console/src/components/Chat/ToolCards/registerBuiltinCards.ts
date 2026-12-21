import { BUILTIN_CARD_REGISTRY } from "./cards";
import { adaptRegistryForV1 } from "./adapters/v1Adapter";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cached: Record<string, React.FC<any>> | null = null;

/** Built-in tool cards in the shape @agentscope-ai/chat expects. Computed once. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getBuiltinToolRenderConfig(): Record<string, React.FC<any>> {
  if (!cached) {
    cached = adaptRegistryForV1(BUILTIN_CARD_REGISTRY);
  }
  return cached;
}
