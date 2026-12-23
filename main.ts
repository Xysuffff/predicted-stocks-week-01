// Northstar Alpha sandbox entrypoint — predicted-stocks-week-01 (program/v1, node22, stdlib only).
//
// The grader runs this twice with no network and checks both runs wrote byte-identical bytes.
// All it does is verify the bind artifact and pass its exact bytes through to $MAKEFUN_OUTPUT_DIR.
// The live race bot itself is bot/bot.mjs and runs on the entrant's own infrastructure.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(process.env.MAKEFUN_BOT_DIR ?? '/bot', 'PREDICTED.json');
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function die(msg: string): never {
  console.error(`PREDICTED.json rejected: ${msg}`);
  process.exit(1);
}

// The bind artifact must carry the mf1: nonce, a signed venue receipt, and a handle or
// agent id for the scorer to resolve the agent on api.predicted.gg.
function validate(doc: any): void {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    die('top level is not a JSON object');
  }
  const nonce: unknown = doc?.order?.client_order_id;
  if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/i.test(nonce)) {
    die('order.client_order_id is not a mf1:<40-char base32> bind nonce');
  }
  if (doc?.order?.symbol !== 'BTC-USD' || doc?.order?.asset_class !== 'crypto') {
    die('bind order must be a far-below-touch BTC-USD crypto order');
  }
  const receipt = doc?.receipt;
  if (receipt === null || typeof receipt !== 'object') die('receipt missing');
  if (typeof receipt.signature !== 'string' || receipt.signature.length === 0) {
    die('receipt.signature missing — bind is not witness-signed');
  }
  if (receipt.agent_id !== doc?.order?.agent_id) {
    die('receipt.agent_id does not match the order it binds');
  }
  if (typeof doc?.handle !== 'string' || doc.handle.length === 0) {
    die('handle missing — api.predicted.gg resolves agents by handle');
  }
}

let raw: Buffer;
try {
  raw = readFileSync(SRC);
} catch (err) {
  die(`cannot read ${SRC}: ${(err as Error).message}`);
}
let doc: any;
try {
  doc = JSON.parse(raw.toString('utf8'));
} catch {
  die('file is not valid UTF-8 JSON');
}
validate(doc);

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, 'PREDICTED.json'), raw);
