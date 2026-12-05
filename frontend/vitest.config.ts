import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": path.resolve(__dirname, ".") },
  },
  test: {
    environment: "jsdom",
    // S3c: the API client only sends root-relative `/api/...` URLs, so the jsdom
    // document origin is pinned to the same absolute base the suite's MSW
    // handlers already use; MSW resolves relative requests against it.
    environmentOptions: { jsdom: { url: "http://test.local/" } },
    globals: true,
    setupFiles: ["./vitest.setup.ts"],
    exclude: ["node_modules", "e2e/**"],
  },
});
