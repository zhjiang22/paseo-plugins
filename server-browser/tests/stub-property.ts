import type { TestContext } from 'node:test';

/** Gives target[key] another value until the test ends. Like t.mock.property, which only exists from Node 22.20 on. */
export function stubProperty<T extends object, K extends keyof T>(t: TestContext, target: T, key: K, value: T[K]): void {
  const original = Object.getOwnPropertyDescriptor(target, key)!;
  Object.defineProperty(target, key, { configurable: true, enumerable: original.enumerable, value });
  t.after(() => { Object.defineProperty(target, key, original); });
}
