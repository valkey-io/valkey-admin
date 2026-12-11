import { defineConfig } from "vitest/config"

// End-to-end tests load the real Glide client. Its native module does not
// load through the vitest module transform, so Node loads it directly.
export default defineConfig({
  test: {
    include: ["src/__e2e__/**/*.e2e.test.js"],
    fileParallelism: false,
    server: { deps: { external: [/@valkey\/valkey-glide/] } },
  },
})
