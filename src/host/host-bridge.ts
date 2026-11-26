// Browser entry for the HOST side of MCP Apps.
// server.ts bundles this (plus the SDK's dependencies) with esbuild and serves it
// at /vendor/app-bridge.js, so public/app.js can `import { AppBridge } ...`.
export { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
