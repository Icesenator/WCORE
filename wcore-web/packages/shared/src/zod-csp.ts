import { config } from "zod";

/**
 * Zod 4 compiles object parsers with new Function() when eval is allowed, and probes for it with
 * Function("") the first time. Under a Content-Security-Policy without 'unsafe-eval' that probe is
 * reported (Report-Only) or blocked then caught. The site calls this once, before any parse: the
 * parsers stay interpreted and no eval runs at all (audit of 11/11, W9). The API does not call it.
 */
export function disableZodEval(): void {
  config({ jitless: true });
}
