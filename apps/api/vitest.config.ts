import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The real-database tests share one database and reset its tables, so test files must not overlap.
    fileParallelism: false,
  },
});
