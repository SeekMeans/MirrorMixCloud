import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { bootProgress } from "./scripts/bootProgress";

export default defineConfig({
  plugins: [react(), bootProgress()],
  root: "client",
  build: {
    outDir: "../dist",
    emptyOutDir: true,
  },
  test: {
    root: ".",
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // The interface copy is checked in Chinese unless a test switches it.
    setupFiles: ["tests/setup.ts"],
  },
});
