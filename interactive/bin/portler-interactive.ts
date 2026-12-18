#!/usr/bin/env node
import { main } from '../src/main.ts';

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`[portler-interactive] error: ${(error as Error).message}\n`);
    process.exit(1);
  },
);
