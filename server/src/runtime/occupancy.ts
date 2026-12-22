// Port of runtime/occupancy.py.
export function occupancyConflict(
  kind: string,
  name: string,
  ownerPluginId = "",
): string {
  if (ownerPluginId) {
    return `${kind} '${name}' already registered by plugin '${ownerPluginId}'`;
  }
  return `${kind} '${name}' 已被一个未标注归属的贡献占用`;
}
