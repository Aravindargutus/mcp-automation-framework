import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // mcp-probe is linked from ../mcp-probe (file: dependency), which sits
  // outside this app's folder. Widen Turbopack's root so it can resolve it,
  // and load it at runtime as a normal Node package (it spawns processes).
  turbopack: {
    root: path.join(__dirname, ".."),
  },
  serverExternalPackages: ["mcp-probe"],
};

export default nextConfig;
