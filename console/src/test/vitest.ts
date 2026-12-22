// "vitest" 模块的 bun:test 兼容层：测试文件统一从 "vitest" 导入
// describe/it/vi 等 API，bun test preload 里把该说明符解析到本文件。
// bun:test 的 vi 与 vitest 的 vi 接口同名（含 mock/spyOn/fake timers），
// vi.mock 工厂在 bun 下同样可用（mock.module 语义由 bun:test 提供）。
import { vi as bunVi, type Mock as BunMock } from "bun:test";

export {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

// vitest 的 Mock 带默认类型参数，bun 的 Mock<T> 必填。
export type Mock<T = (...args: any[]) => any> = BunMock<
  T extends (...args: any[]) => any ? T : (...args: any[]) => any
>; // eslint-disable-line @typescript-eslint/no-explicit-any

type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
type LooseMock<T extends AnyFn> = BunMock<T> & BunMock<AnyFn> & typeof fetch;

type LooseFn = {
  <T extends AnyFn>(impl?: T): LooseMock<T>;
  (...args: any[]): any; // eslint-disable-line @typescript-eslint/no-explicit-any
};

export const vi = bunVi as unknown as Omit<typeof bunVi, "fn" | "mocked"> & {
  fn: LooseFn;
  mocked: <T>(value: T) => T extends AnyFn ? LooseMock<T> : BunMock<AnyFn> & T;
};

// bun 的 Matchers.toEqual/toBe 按被断言值类型收窄参数，vitest 不收窄：
// 测试里用部分形状的对象或宽类型变量断言完整响应类型时，bun 下报
// 重载错误。给 Matchers 补 unknown 重载，匹配任意期望值。
// jest-dom 的 bun.d.ts 声明 Matchers<T = any>，与 bun-types 的
// T = unknown 冲突（TS2428），故这里按 bun-types 参数声明并并入
// jest-dom 的 TestingLibraryMatchers（其 ./matchers 子路径导出）。
import type { TestingLibraryMatchers } from "@testing-library/jest-dom/matchers";

declare module "bun:test" {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  interface Matchers<T = unknown> extends TestingLibraryMatchers<any, T> {
    toEqual(expected: unknown): T;
    toStrictEqual(expected: unknown): T;
    toBe(expected: unknown): T;
    toContain(expected: unknown): T;
  }
}
