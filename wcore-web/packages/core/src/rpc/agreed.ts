/** What two nodes give alike (one, for a chain with a single node), looked for among the first four. */
export async function readAgreed<T>(endpoints: string[], read: (endpoint: string) => Promise<T>): Promise<{ value: T | null; errors: string[] }> {
  const nodes = endpoints.slice(0, 4);
  const errors: string[] = [];
  const answers: Array<{ value: T; as: string }> = [];
  for (let i = 0; i < nodes.length; i += 2) {
    for (const s of await Promise.allSettled(nodes.slice(i, i + 2).map(read))) {
      if (s.status === "fulfilled") answers.push({ value: s.value, as: JSON.stringify(s.value) });
      else errors.push(s.reason instanceof Error ? s.reason.message : String(s.reason));
    }
    const agreed = answers.find((a) => answers.filter((other) => other.as === a.as).length >= Math.min(2, nodes.length));
    if (agreed) return { value: agreed.value, errors: [] };
  }
  return { value: null, errors: answers.length ? ["nodes disagree or do not answer", ...errors] : errors };
}
