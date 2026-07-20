// Contract test for packages/work/src/deliberation/types.js
//
// types.js is the committed transpiled artifact of the type-only types.ts
// module. The companion test (types-js-artifact-runtime-free.test.ts) proves
// the artifact smuggles in NO runtime values, and its comments assert that
// "only the non-enumerable `__esModule` marker may exist" — but nothing
// actually verifies that marker is present.
//
// That marker is the CJS→ESM interop contract: TypeScript emits
// `Object.defineProperty(exports, "__esModule", { value: true })` so that ESM
// consumers doing `import x from ".../types.js"` bind `default` correctly. If a
// regeneration or hand-edit drops the marker, default-import interop breaks
// silently while the runtime-free test still passes. This test guards that gap
// by inspecting the real CJS exports object via `createRequire`.

import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const mod = require("../../src/deliberation/types.js") as Record<string, unknown>;

describe("deliberation/types.js preserves the __esModule interop marker", () => {
  it("sets __esModule to true", () => {
    expect(mod.__esModule).toBe(true);
  });

  it("keeps __esModule non-enumerable so it never leaks as a runtime export", () => {
    const descriptor = Object.getOwnPropertyDescriptor(mod, "__esModule");
    expect(descriptor).toBeDefined();
    expect(descriptor?.enumerable).toBe(false);
    // Enumerable own keys stay empty: the module contributes no runtime binding.
    expect(Object.keys(mod)).toEqual([]);
  });
});
