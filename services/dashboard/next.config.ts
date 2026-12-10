import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  experimental: {
    serverActions: {
      bodySizeLimit: "5mb",
    },
    // With middleware present, Next buffers a clone of every matched request
    // body and cuts it at this size (default 10 MB). Article uploads send a
    // 10 MB image plus multipart overhead, so keep headroom above that.
    middlewareClientMaxBodySize: "25mb",
  },
};

export default nextConfig;
