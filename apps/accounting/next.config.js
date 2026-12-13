const path = require('path');

/** @type {import('next').NextConfig} */
const nextConfig = {
  distDir: process.env.NEXT_DIST_DIR || '.next',
  /* The app imports ../shared, so file tracing starts at the repository root. Pinned explicitly: the repository has
     a lockfile at its root and one per app, and Next.js 15 would otherwise guess the root. */
  outputFileTracingRoot: path.join(__dirname, '..', '..'),
  /* Resolved by Node at run time instead of bundled: exceljs pulls in unzipper, whose S3 reader (never used here)
     names an optional AWS SDK that webpack cannot resolve; puppeteer-core and the serverless Chromium are ES modules
     loaded with import(). Vercel still traces their files into the functions. */
  serverExternalPackages: ['exceljs', 'puppeteer-core', '@sparticuz/chromium'],
  /* @sparticuz/chromium (an ES module since v133) loads its compressed browser from bin/ at run time, which file
     tracing cannot see; without this the PDF functions on Vercel fail with "The input directory .../bin does not
     exist". Only the routes that render PDFs get the files. */
  outputFileTracingIncludes: {
    '/api/**/pdf': ['./node_modules/@sparticuz/chromium/bin/**/*'],
  },
};
module.exports = nextConfig;
