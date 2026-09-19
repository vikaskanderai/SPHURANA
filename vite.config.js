import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    // Deliberate: Sphurana is a LAN tool by design (network scanning,
    // connecting out to other machines' Postgres servers), so this binds to
    // every interface, not just localhost — meaning both the app and the
    // login endpoint behind it are reachable by anyone else on the same
    // network, not just this machine. Run it behind a firewall/VPN, not on
    // an open or untrusted network.
    host: true,
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:4000",
        changeOrigin: true,
        // Without this, every client on the LAN looks identical to Express
        // (all proxied requests arrive from Vite's own loopback connection),
        // which broke per-IP login lockout: one person's failed attempts
        // could lock out everyone else. xfwd adds X-Forwarded-For so the
        // backend can see the real client IP — see server/index.js's
        // matching `trust proxy` setting.
        xfwd: true,
      },
    },
  },
});
