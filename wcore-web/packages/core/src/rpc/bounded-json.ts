/**
 * Reads a JSON answer without ever holding more than `maxBytes` of it: a public node may send
 * anything. Counts decoded bytes, so a compressed answer cannot get around the limit.
 */
export async function readBoundedJson(res: Response, maxBytes: number): Promise<unknown> {
  if (!res.body) return res.json();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`response larger than ${maxBytes} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}
