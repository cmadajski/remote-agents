// JSON permits literal U+2028/U+2029. Split on LF *bytes* only, decoding whole records.
export function jsonLines(receive: (record: Record<string, unknown>) => void, maxBytes = 2 ** 20) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let chunks: Buffer[] = [];
  let length = 0;
  return (data: Buffer) => {
    let start = 0;
    while (start < data.length) {
      const lf = data.indexOf(10, start);
      const part = data.subarray(start, lf < 0 ? data.length : lf);
      length += part.length;
      if (length > maxBytes) throw new Error('Oversized RPC record');
      chunks.push(part);
      if (lf === -1) break;
      const record: unknown = JSON.parse(decoder.decode(Buffer.concat(chunks, length)));
      if (!isRecord(record) || typeof record.type !== 'string') throw new Error('Invalid RPC record');
      receive(record);
      length = 0;
      chunks = [];
      start = lf + 1;
    }
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
