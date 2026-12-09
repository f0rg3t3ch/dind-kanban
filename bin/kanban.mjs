#!/usr/bin/env node
// CLI entry: starts the Kanban board server, configured from KANBAN_* env vars.
//
//   node bin/kanban.mjs [--demo] [--help]

import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = `Usage: node bin/kanban.mjs [--demo] [--help]

Starts the Kanban board server.

Environment:
  KANBAN_HOST        listen address (default 0.0.0.0)
  KANBAN_PORT        listen port, integer 1-65535 (default 7100)
  KANBAN_EVENTS      path to events.jsonl (default /stack/state/assign/events.jsonl)
  KANBAN_ASSIGN_DIR  assign dir holding open-task records (default: dirname of KANBAN_EVENTS)
  KANBAN_USAGE_DIR   dir of agent transcripts for token counts: <dir>/<agent>/<project>/*.jsonl (default: off)

Options:
  --demo             use a temp events file and an empty assign dir, and run the
                     fake broker (scripts/demo.mjs) to generate events
                     KANBAN_DEMO_SPEED (default 1), KANBAN_DEMO_COUNT (default 40)
  --help             print this help and exit
`;

const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const unknown = args.filter((arg) => arg !== '--demo');
if (unknown.length > 0) {
  console.error(`kanban: unknown argument: ${unknown[0]}`);
  process.stderr.write(USAGE);
  process.exit(1);
}

const demo = args.includes('--demo');

const host = process.env.KANBAN_HOST || '0.0.0.0';

const portText = process.env.KANBAN_PORT ?? '7100';
const port = Number(portText);
if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`kanban: KANBAN_PORT must be an integer from 1 to 65535, got "${portText}"`);
  process.exit(1);
}

// Same rules as scripts/demo.mjs parseArgs, checked here so a bad value fails
// at startup instead of making the demo silently write nothing.
let demoSpeed = 1;
let demoCount = 40;
if (demo) {
  const speedText = process.env.KANBAN_DEMO_SPEED ?? '1';
  demoSpeed = Number(speedText);
  if (!(demoSpeed > 0)) {
    console.error(`kanban: KANBAN_DEMO_SPEED must be a number above 0, got "${speedText}"`);
    process.exit(1);
  }
  const countText = process.env.KANBAN_DEMO_COUNT ?? '40';
  demoCount = Number(countText);
  if (!Number.isInteger(demoCount) || demoCount < 1) {
    console.error(`kanban: KANBAN_DEMO_COUNT must be a whole number, 1 or more, got "${countText}"`);
    process.exit(1);
  }
}

const webDir = fileURLToPath(new URL('../web/', import.meta.url));

let eventsPath;
let assignDir;
if (demo) {
  eventsPath = join(tmpdir(), 'kanban-demo', `events-${process.pid}.jsonl`);
  mkdirSync(dirname(eventsPath), { recursive: true });
  assignDir = mkdtempSync(join(tmpdir(), 'kanban-demo-assign-'));
} else {
  eventsPath = process.env.KANBAN_EVENTS || '/stack/state/assign/events.jsonl';
  assignDir = process.env.KANBAN_ASSIGN_DIR || dirname(eventsPath);
}

// The server module is imported only after argument parsing, so --help works
// even when src/server.mjs is broken.
const { createKanban } = await import('../src/server.mjs');
const demoBroker = demo ? await import('../scripts/demo.mjs') : null;

// Token usage is off unless KANBAN_USAGE_DIR is set; --demo never reads it.
const usageEnv = process.env.KANBAN_USAGE_DIR;
const usageDir = !demo && typeof usageEnv === 'string' && usageEnv !== '' ? usageEnv : undefined;

const k = createKanban({ eventsPath, assignDir, webDir, usageDir });

k.server.on('error', (err) => {
  console.error(`kanban: cannot listen on ${host}:${port}: ${err.message}`);
  process.exit(1);
});

const shutdown = () => {
  k.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

k.start();

k.server.listen(port, host, () => {
  if (demoBroker) {
    demoBroker.runDemo({
      out: eventsPath,
      speed: demoSpeed,
      count: demoCount,
    }).catch((err) => {
      console.error(`kanban: demo broker failed: ${err.message}`);
    });
  }
  console.log(`kanban: http://${host}:${port}  events=${eventsPath}`);
});
