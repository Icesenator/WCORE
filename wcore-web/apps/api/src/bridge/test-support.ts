import { relayOrderId } from "@wcore/shared";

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

/**
 * A recorded Relay quote whose order is open for ten more minutes: the guard refuses orders about to expire or open for
 * more than a day, and the recorded ones carry a fixed date. The order id is recomputed and written into the deposit.
 */
export function withFreshDeadline(quote: any, seconds = 600): any {
  const deadline = Math.floor(Date.now() / 1000) + seconds;
  const order = quote.protocol.v2.orderData;
  order.output.deadline = deadline;
  for (const refund of order.inputs[0].refunds) refund.deadline = deadline;
  const id = relayOrderId(order)!;
  quote.protocol.v2.orderId = id;
  const deposit = quote.steps[quote.steps.length - 1].data;
  deposit.data = deposit.data.slice(0, -64) + id.slice(2);
  return quote;
}
