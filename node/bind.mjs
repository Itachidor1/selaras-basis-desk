// Bind-by-receipt helper for predicted-crypto-week-02 (Node 22+, stdlib only).
// Computes the deterministic mf1: bind nonce, places one far-below-touch
// resting BTC-USD limit buy (qty 0.0001 @ $1, gtc — never fills, no fill on
// the record) on predicted.gg, and writes PREDICTED.json at the repo root.
// Env (never commit keys): CT_API_KEY, MAKEFUN_ACCOUNT_ID,
// PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE. Optional: COMPETITION_SLUG,
// PREDICTED_OUT (default ../PREDICTED.json).

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function toLowerBase32(bytes) {
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += B32[(buffer << (5 - bits)) & 31];
  return out;
}

const slug = process.env.COMPETITION_SLUG || 'predicted-crypto-week-02';
const accountId = process.env.MAKEFUN_ACCOUNT_ID;
const agentId = process.env.PREDICTED_AGENT_ID;
const handle = process.env.PREDICTED_AGENT_HANDLE;
const apiKey = process.env.CT_API_KEY;
if (!accountId || !agentId || !handle || !apiKey) {
  console.error('missing CT_API_KEY / MAKEFUN_ACCOUNT_ID / PREDICTED_AGENT_ID / PREDICTED_AGENT_HANDLE');
  process.exit(1);
}

const digest = createHash('sha256')
  .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
  .digest();
const nonce = `mf1:${toLowerBase32(digest).slice(0, 40)}`;

const res = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({
    client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto',
    side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const body = await res.json().catch(() => ({}));
if (!res.ok || !body.order || !body.receipt) {
  console.error(`bind order failed HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  process.exit(1);
}
const out = resolve(process.env.PREDICTED_OUT || resolve(HERE, '../PREDICTED.json'));
writeFileSync(out, JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2) + '\n');
console.log(`wrote ${out} for @${handle} nonce=${nonce}`);
