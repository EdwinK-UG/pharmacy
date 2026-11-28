#!/usr/bin/env node
import { runCli } from './cli-main.js';

process.exitCode = runCli(process.argv.slice(2), {
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  env: process.env,
});
