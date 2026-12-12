/** zlib (RFC 1950) via the browser's built-in Compression Streams. No libraries, no network. */

async function run(stream: CompressionStream | DecompressionStream, data: Uint8Array): Promise<Uint8Array> {
  const out = new Blob([data as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

export const inflate = (data: Uint8Array) => run(new DecompressionStream('deflate'), data);
export const deflate = (data: Uint8Array) => run(new CompressionStream('deflate'), data);
