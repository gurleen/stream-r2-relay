import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          STREAM_CUSTOMER_CODE: "testcode",
          STREAM_WEBHOOK_SECRET: "whsec-test",
          VIEWER_TOKEN_SECRET: "viewer-secret-test",
          KEY_ENCRYPTION_SECRET: "kek-secret-test",
          DEV_MODE: "true",
          SESSION_CHECK_TTL_MS: "0",
          POLL_INTERVAL_MS: "1000",
          DISCONNECT_GRACE_MS: "0",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
