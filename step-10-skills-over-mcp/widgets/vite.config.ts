/**
 * Builds ONE widget (chosen by the WIDGET environment variable) into a single,
 * self-contained HTML file: React, the MCP Apps library, the code and the styles are all
 * inlined. The chat app shows widgets in a sealed iframe whose security policy blocks
 * scripts from anywhere else, so anything not inlined would leave a blank box.
 */
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const widget = process.env.WIDGET;
if (!widget) throw new Error("Set WIDGET to the folder name, e.g. WIDGET=orders-table");

export default defineConfig({
  root: `${import.meta.dirname}/${widget}`,
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: `${import.meta.dirname}/../dist/widgets/${widget}`,
    emptyOutDir: true,
    // Small enough for a chat: no source maps, minified.
    sourcemap: false,
  },
  logLevel: "warn",
});
