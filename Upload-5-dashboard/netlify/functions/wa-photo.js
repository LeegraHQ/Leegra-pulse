// GET /api/wa-photo?id=wa-<name>
//
// Philips PH-201 only. Serves one WhatsApp-group visit photo straight out of
// the static photo packs (public/reports/philips/whatsapp-packs/pack-N.bin),
// so the photos work as soon as the deploy is live — no upload step.
// _philips-whatsapp-photo-index.json maps each id to [pack, byte offset, length];
// the bytes are read from the site's own copy of the pack with a Range request.

const INDEX = require('./_philips-whatsapp-photo-index.json');

exports.handler = async (event) => {
  const id = String((event.queryStringParameters || {}).id || '');
  const hit = INDEX[id];
  if (!hit) return { statusCode: 404, body: 'Photo not found' };
  const [pack, off, len] = hit;
  const host = (event.headers && (event.headers['x-forwarded-host'] || event.headers.host)) || '';
  const base = process.env.URL || (host ? 'https://' + host : '');
  const url = `${base}/reports/philips/whatsapp-packs/pack-${pack}.bin`;
  try {
    const r = await fetch(url, { headers: { Range: `bytes=${off}-${off + len - 1}` } });
    if (!r.ok) return { statusCode: 502, body: 'Photo pack unavailable' };
    let buf = Buffer.from(await r.arrayBuffer());
    // A server that ignores Range sends the whole pack: cut the photo out.
    if (r.status === 200 && buf.length > len) buf = buf.subarray(off, off + len);
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800, immutable' },
      isBase64Encoded: true,
      body: buf.toString('base64'),
    };
  } catch (e) {
    return { statusCode: 502, body: 'Photo pack unavailable' };
  }
};
