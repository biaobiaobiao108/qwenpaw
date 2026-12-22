// Port of loop/compiler.py.
import type { GateInstanceConfig } from "../modes/loop-config.ts";
import { getGateCatalog, type GateCatalog } from "./catalog.ts";
import { ConfiguredGate, StopHandler } from "./gates/index.ts";

export interface CompilableLoopMode {
  gates: GateInstanceConfig[];
}

export function compileLoopMode(
  config: CompilableLoopMode,
  catalog: GateCatalog | null = null,
): StopHandler {
  const gateCatalog = catalog ?? getGateCatalog();
  for (const gate of config.gates) {
    gateCatalog.validateParams(gate.type, gate.params);
  }
  const enabled = config.gates.filter((g) => g.enabled);
  gateCatalog.validateExclusiveGroups(enabled.map((g) => g.type));
  const configured = enabled.map(
    (gateConfig, index) =>
      new ConfiguredGate({
        instanceId: gateConfig.id,
        order: index * 10,
        gate: gateCatalog.create(gateConfig.type, gateConfig.params),
      }),
  );
  const handler = new StopHandler();
  handler.replace(configured);
  return handler;
}
