#!/usr/bin/env node
import { main } from "./cli.js";

function exitAfterDrain(code: number): void {
  // electron-builder cleanup hooks can leave handles open or override exitCode on failure;
  // flush stdio streams first so piped CI logs are never truncated, then exit explicitly.
  process.exitCode = code;
  process.stdout.write("", () => {
    process.stderr.write("", () => {
      process.exit(code);
    });
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) exitAfterDrain(code);
    else process.exitCode = 0;
  },
  (error: unknown) => {
    console.error(error);
    exitAfterDrain(1);
  },
);
