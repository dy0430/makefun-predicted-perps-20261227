// Sandbox entrypoint for predicted-perps-week-01 (program/v1, Node 22, standard library only).
// Copies PREDICTED.json from MAKEFUN_BOT_DIR to MAKEFUN_OUTPUT_DIR.
// Live trading runs on your own infrastructure using starter/node/bot.mjs;
// this sandbox runs with no network and env_secrets: false.
//
// env_secrets: false — never embed or read secrets in code submitted for sandbox execution.
// The sandbox entrypoint only copies PREDICTED.json to /output/PREDICTED.json.
// Live trading is performed externally with CT_API_KEY from the environment.

import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });

try {
  const src = join(BOT_DIR, 'PREDICTED.json');
  const dst = join(OUTPUT_DIR, 'PREDICTED.json');
  copyFileSync(src, dst);
  const stats = statSync(dst);
  if (stats.size === 0) {
    console.error('PREDICTED.json is empty (0 bytes) — refusing to proceed');
    process.exit(1);
  }
  console.log(`Copied PREDICTED.json (${stats.size} bytes) from ${BOT_DIR} to ${OUTPUT_DIR}`);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}