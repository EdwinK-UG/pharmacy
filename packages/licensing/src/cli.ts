#!/usr/bin/env node
import { runCliAsync } from './cli-main.js';

process.exitCode = await runCliAsync(process.argv.slice(2), {
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  env: process.env,
});
