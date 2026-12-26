import { fileURLToPath, URL } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    clearMocks: true,
    environment: 'node',
    // .test-tmp holds archived review reproductions of bugs that are now fixed.
    exclude: [...configDefaults.exclude, '.test-tmp/**'],
  },
});
