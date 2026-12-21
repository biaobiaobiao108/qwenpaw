import type React from "react";

export type Localized<T> = T | ((locale: string) => T);

export function resolveLocalized<T>(
  value: Localized<T> | undefined,
  locale: string,
): T | undefined {
  if (value === undefined) return undefined;
  return typeof value === "function"
    ? (value as (l: string) => T)(locale)
    : value;
}

export type MenuLocation =
  | "primary.agentScoped"
  | "primary.settings"
  | "userMenu";

export interface MenuItem {
  id: string;
  location?: MenuLocation;
  parentId?: string;
  before?: string;
  after?: string;
  order?: number;
  label: string | (() => React.ReactNode);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  icon?: React.ComponentType<any> | React.ReactNode;
  route?: string;
  href?: string;
  visible?: () => boolean;
  isGroup?: boolean;
  divider?: boolean;
}

export type RouteDomain =
  | "chat"
  | "tasks"
  | "workspace"
  | "extensions"
  | "settings";

export type RouteScope = "global" | "agent" | "session" | "workspace";

export type RouteLayout = "standard" | "workbench" | "immersive";

export type RouteNavigation = "rail" | "context" | "settings" | "search-only";

export interface RouteMeta {
  domain: RouteDomain;
  title: Localized<string>;
  description?: Localized<string>;
  scope: RouteScope;
  layout: RouteLayout;
  navigation: RouteNavigation;
}

export interface Route {
  id: string;
  path: string;
  caseSensitive?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  component: React.ComponentType<any>;
  meta?: RouteMeta;
}

export interface ResolvedRoute {
  id: string;
  path: string;
  caseSensitive?: boolean;
  source: string;
  meta?: RouteMeta;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Component: React.ComponentType<any>;
}
