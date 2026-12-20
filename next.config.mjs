/** @type {import('next').NextConfig} */
const nextConfig = {
  // Primus Core SDK ships a native addon + WASM. Keep it external so Next
  // does not try to bundle it; it is loaded only inside the /api/proof
  // route (Node runtime). See README-fa.md: Vercel serverless may not be
  // able to build/run the native addon — a long-running Node host is the
  // fallback for the proof backend.
  serverExternalPackages: ['@primuslabs/zktls-core-sdk'],
};
export default nextConfig;
