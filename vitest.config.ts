import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Native search/ONNX workers also use CPU threads; avoid oversubscribing CI hosts.
  // Many tests start real processes (Git, native binaries): the 5 s default fails on a busy machine.
  test: { setupFiles: ['./tests/setup.ts'], maxWorkers: 2, testTimeout: 30_000 },
});
