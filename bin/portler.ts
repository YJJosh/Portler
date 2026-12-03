#!/usr/bin/env node
import { runPortler } from '../src/cli/entry.ts';

// No top-level await: the standalone binary bundles this file as CommonJS (scripts/build-binary.ts).
void runPortler();
