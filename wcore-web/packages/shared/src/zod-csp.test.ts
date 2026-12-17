import { expect, test } from "vitest";
import { config } from "zod";
import { disableZodEval } from "./zod-csp";

test("disableZodEval turns Zod's JIT (and its eval probe) off", () => {
  disableZodEval();
  expect(config().jitless).toBe(true);
});
