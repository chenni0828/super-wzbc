export async function encodeOfficialBankPayload(content: string): Promise<string> {
  if (typeof CompressionStream === "undefined") {
    throw new Error("当前浏览器不支持题库压缩，请升级浏览器后重试");
  }
  const bytes = new TextEncoder().encode(content);
  const body = new Response(bytes).body;
  if (!body) {
    throw new Error("题库压缩失败，请重试");
  }
  const compressed = await new Response(
    body.pipeThrough(new CompressionStream("gzip"))
  ).arrayBuffer();
  const payloadBytes = new Uint8Array(compressed);
  if (
    payloadBytes.length < 2 ||
    payloadBytes[0] !== 0x1f ||
    payloadBytes[1] !== 0x8b
  ) {
    throw new Error("题库压缩失败，请重试");
  }
  let binary = "";
  for (let offset = 0; offset < payloadBytes.length; offset += 0x8000) {
    binary += String.fromCharCode(
      ...payloadBytes.subarray(offset, offset + 0x8000)
    );
  }
  return btoa(binary);
}
