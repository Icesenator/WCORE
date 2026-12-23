/** Reads a JSON answer without ever holding more than `maxBytes` of it: a public node may send anything. */
export async function readBoundedJson(res: Response, maxBytes: number): Promise<unknown> {
  if (!res.body) return res.json();
  return JSON.parse(await readBoundedText(res, maxBytes));
}

/**
 * Same limit for a text. Counts decoded bytes, so a compressed answer cannot get around it.
 * Past the limit the answer is refused, or cut there with `truncate`.
 */
export async function readBoundedText(res: Response, maxBytes: number, opts: { truncate?: boolean } = {}): Promise<string> {
  if (!res.body) return res.text();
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
      if (opts.truncate) return text + decoder.decode(value.subarray(0, value.byteLength - (total - maxBytes)));
      throw new Error(`response larger than ${maxBytes} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
