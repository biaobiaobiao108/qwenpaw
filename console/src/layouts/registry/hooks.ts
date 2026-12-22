import { BUILTIN_MENU } from "./builtinMenu";
import { BUILTIN_ROUTES } from "./builtinRoutes";
import type { MenuItem, MenuLocation, ResolvedRoute } from "./types";

function byOrder(a: MenuItem, b: MenuItem): number {
  return (a.order ?? Infinity) - (b.order ?? Infinity);
}

function topoSort(items: MenuItem[]): MenuItem[] {
  const byId = new Map(items.map((i) => [i.id, i] as const));
  const adj = new Map<string, Set<string>>();
  const indeg = new Map<string, number>();
  for (const i of items) {
    adj.set(i.id, new Set());
    indeg.set(i.id, 0);
  }
  for (const i of items) {
    if (i.before && byId.has(i.before)) {
      adj.get(i.id)!.add(i.before);
      indeg.set(i.before, (indeg.get(i.before) ?? 0) + 1);
    }
    if (i.after && byId.has(i.after)) {
      adj.get(i.after)!.add(i.id);
      indeg.set(i.id, (indeg.get(i.id) ?? 0) + 1);
    }
  }
  const ready: MenuItem[] = items.filter((i) => (indeg.get(i.id) ?? 0) === 0);
  ready.sort(byOrder);
  const out: MenuItem[] = [];
  while (ready.length > 0) {
    const next = ready.shift()!;
    out.push(next);
    for (const childId of adj.get(next.id) ?? []) {
      const d = (indeg.get(childId) ?? 0) - 1;
      indeg.set(childId, d);
      if (d === 0) {
        const child = byId.get(childId);
        if (child) {
          ready.push(child);
          ready.sort(byOrder);
        }
      }
    }
  }
  if (out.length < items.length) {
    const remaining = items.filter((i) => !out.includes(i)).sort(byOrder);
    out.push(...remaining);
  }
  return out;
}

function sortAndTree(items: MenuItem[]): MenuItem[] {
  const sorted = topoSort(items);
  const byId = new Map(sorted.map((i) => [i.id, i] as const));
  const childrenOf = new Map<string, MenuItem[]>();
  const topLevel: MenuItem[] = [];
  for (const item of sorted) {
    if (item.parentId && byId.has(item.parentId)) {
      const arr = childrenOf.get(item.parentId) ?? [];
      arr.push(item);
      childrenOf.set(item.parentId, arr);
    } else {
      topLevel.push(item);
    }
  }
  return topLevel.map((parent) => {
    const kids = childrenOf.get(parent.id);
    if (!kids) return parent;
    return Object.assign({}, parent, { __children: kids } as Partial<MenuItem>);
  });
}

const menuSnapshots = new Map<MenuLocation, MenuItem[]>();

export function useMenuItems(location: MenuLocation): MenuItem[] {
  let built = menuSnapshots.get(location);
  if (!built) {
    built = sortAndTree(
      BUILTIN_MENU.filter(
        (i) =>
          (i.location ?? "primary.settings") === location &&
          i.visible?.() !== false,
      ),
    );
    menuSnapshots.set(location, built);
  }
  return built;
}

const RESOLVED_BUILTIN_ROUTES: ResolvedRoute[] = BUILTIN_ROUTES.map(
  (route) => ({
    id: route.id,
    path: route.path,
    caseSensitive: route.caseSensitive,
    source: "core",
    meta: route.meta,
    Component: route.component,
  }),
);

export function useRoutes(): ResolvedRoute[] {
  return RESOLVED_BUILTIN_ROUTES;
}
