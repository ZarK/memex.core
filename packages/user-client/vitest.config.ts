import { defineConfig } from "vitest/config";

// These tests start other programs (a second Node process, the stand-in service of the node-client tests). On a GitHub
// Windows runner that runs the other packages' tests at the same time, a cold program takes seconds to start. 60 s on
// Windows still stops a test that hangs.
export default defineConfig({ test: { testTimeout: process.platform === "win32" ? 60_000 : 5_000 } });
