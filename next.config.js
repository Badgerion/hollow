/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    // Prevent bundling of Node.js-only modules for the client (Next.js 14 API)
    serverComponentsExternalPackages: [
      'happy-dom',
      'stasis-x5-engine', // WASM package: JS host + guest.wasm, load at runtime
      'got-scraping',       // ESM-only; its browserslist/header-generator deps
      'header-generator',  // trigger "cannot statically extract" warnings when
      'browserslist',      // webpack bundles them — exclude the whole chain
    ],
    // Ship the Stasis guest WASM/bootstrap with serverless functions.
    outputFileTracingIncludes: {
      '/api/**/*': ['./node_modules/stasis-x5-engine/assets/**/*'],
    },
  },

  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        net: false,
        tls: false,
        crypto: false,
      };
    }
    return config;
  },
};

module.exports = nextConfig;
