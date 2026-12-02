import { defineConfig } from 'vitest/config';

// Unit tests for the bot engine (src/bot), run in Node.
export default defineConfig({
  test: { include: ['src/**/*.test.ts', 'worker/src/**/*.test.ts'], environment: 'node' },
});
