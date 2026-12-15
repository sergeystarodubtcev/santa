'use strict';

const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const [action, resultPath] = process.argv.slice(2);

async function main() {
  if (!['status', 'claim', 'finish'].includes(action) || (action === 'finish' && !resultPath)) {
    throw new Error('Use status, claim or finish <JSON result file>');
  }
  const secret = readFileSync(join(homedir(), '.codex', 'santa-bridge.key'), 'utf8').trim();
  const result = action === 'finish' ? JSON.parse(readFileSync(resultPath, 'utf8')) : {};
  const response = await fetch(`https://santa.speccof.ru/api/codex-requests/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Codex-Bridge-Secret': secret },
    body: JSON.stringify(result), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Request failed with HTTP ${response.status}`);
  process.stdout.write(JSON.stringify(await response.json()) + '\n');
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
