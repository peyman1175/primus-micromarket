/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ['@primuslabs/zktls-core-sdk'],
  outputFileTracingIncludes: {
    '/api/proof': ['./node_modules/@primuslabs/zktls-core-sdk/**/*'],
  },
};
export default nextConfig;
