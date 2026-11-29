import { defineConfig } from "vite";
import { resolve } from "node:path";

// Two pages: the landing page (/) and the live app (/app).
export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        app: resolve(__dirname, "app.html"),
      },
    },
  },
});
