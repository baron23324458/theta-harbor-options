// Sandbox entrypoint (Node 22): copies PREDICTED.json to /output/PREDICTED.json.
// The live bot runs outside the sandbox: node/bot.mjs.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = process.env.OUTPUT_DIR ?? '/output';
mkdirSync(outDir, { recursive: true });
copyFileSync(join(here, 'PREDICTED.json'), join(outDir, 'PREDICTED.json'));
console.log('copied PREDICTED.json to', join(outDir, 'PREDICTED.json'));
