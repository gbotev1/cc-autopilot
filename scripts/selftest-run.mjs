#!/usr/bin/env node
// @ts-check
// selftest-run.mjs: run the three self-test suites concurrently. Each suite is its own `node`
// process with its own mkdtemp temp root and zero shared state, so `npm test` wall-clock is the
// slowest suite (coverage) instead of the sum of all three. Output is buffered per suite and
// printed in the canonical order below so the ✓/✗ lines of concurrent suites never interleave.
// The `selftest*.mjs` basename keeps this runner out of the vendored consumer copy
// (engine.mjs isEngineTestFile), like the suites themselves.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITES = ['selftest.mjs', 'selftest-coverage.mjs', 'selftest-flow.mjs'];

const runs = SUITES.map((suite) => {
  const child = spawn(process.execPath, [join(HERE, suite)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // stdout and stderr interleave into one buffer in arrival order, the same view a terminal
  // gives a directly-run suite.
  /** @type {Buffer[]} */
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stderr.on('data', (chunk) => output.push(chunk));
  /** @type {Promise<number>} */
  const exit = new Promise((resolve) => {
    child.on('error', (error) => {
      output.push(Buffer.from(`✗ ${suite} failed to spawn: ${error.message}\n`));
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
  return { suite, output, exit };
});

let failed = false;
for (const { suite, output, exit } of runs) {
  const code = await exit;
  process.stdout.write(Buffer.concat(output));
  if (code !== 0) {
    failed = true;
    console.error(`✗ ${suite} exited ${code}`);
  }
}
// exitCode, NEVER process.exit(): POSIX pipe writes are asynchronous, and process.exit() drops
// pending stdout/stderr writes, so under CI backpressure a red run's tail (the very failure
// summary this runner exists to surface) would be truncated from the log. Same idiom as
// selftest-harness.mjs finish(); Node exits on its own once the streams drain.
process.exitCode = failed ? 1 : 0;
