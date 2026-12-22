declare module "less" {
  export function render(
    source: string,
    options?: unknown,
  ): Promise<{ css: string }>;
  const less: { render: typeof render };
  export default less;
}

declare module "*.css";

declare module "*.module.less" {
  const classes: { [key: string]: string };
  export default classes;
}

declare module "*.less" {
  const classes: { [key: string]: string };
  export default classes;
}

declare module "*.svg" {
  const src: string;
  export default src;
}

declare module "*.png" {
  const src: string;
  export default src;
}

declare module "*?raw" {
  const src: string;
  export default src;
}
