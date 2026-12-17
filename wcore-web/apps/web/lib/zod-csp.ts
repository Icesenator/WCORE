// The subpath loads Zod alone: the package index would first build every shared schema.
import { disableZodEval } from "@wcore/shared/zod-csp";

// Imported first by components/Web3Provider.tsx, which every page loads: no Zod parser compiles
// with new Function() in the browser, so script-src needs no 'unsafe-eval' (audit of 11/11, W9).
disableZodEval();
