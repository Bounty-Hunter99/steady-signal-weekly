// Sandbox entrypoint for predicted-predictions-week-01 (Node 22, stdlib only).
// The grading sandbox is offline with no secrets; it only needs the
// bind-by-receipt file. Live trading runs outside the sandbox (node/bot.mjs).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied to output');
