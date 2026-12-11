const path = require('path');

/** @type {import('next').NextConfig} */
const nextConfig = {
  distDir: process.env.NEXT_DIST_DIR || '.next',
  /* The app imports ../shared, so file tracing starts at the repository root. Pinned explicitly: the repository has
     a lockfile at its root and one per app, and Next.js 15 would otherwise guess the root. */
  outputFileTracingRoot: path.join(__dirname, '..', '..'),
};
module.exports = nextConfig;
