/** Test double for `fetch`: records the last call and answers from memory (tests never use the network). */
export function reply(status: number, body: unknown) {
  let url = "";
  let init: RequestInit | undefined;
  let calls = 0;
  const fake = (async (u: string | URL | Request, i?: RequestInit) => {
    calls += 1;
    url = String(u);
    init = i;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return Object.assign(fake, {
    url: () => url,
    body: () => JSON.parse(String(init?.body)),
    headers: () => (init?.headers ?? {}) as Record<string, string>,
    count: () => calls,
  });
}

/** Lot 2 methods of a test adapter that is only used for lot 1 calls. */
export const noExecution = {
  prepare: async () => ({ status: "unavailable" as const }),
  status: async () => ({ state: "unknown" as const, destTxHash: null }),
};
