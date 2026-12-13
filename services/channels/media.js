const MAX_BYTES = 4 * 1024 * 1024;

// image download kore base64 kore (Gemini-te pathanor jonno)
async function toBase64(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('image download fail: ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error('image boro');
  const mimeType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
  return { mimeType, data: buf.toString('base64') };
}

module.exports = { toBase64 };
