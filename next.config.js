/** @type {import('next').NextConfig} */
const nextConfig = {
  staticPageGenerationTimeout: 180,
  async rewrites() {
    return [
      { source: '/blend-mashup-generator', destination: '/blend-mashup/index.html' },
      { source: '/synth-micro-studio', destination: '/synth-micro-studio/index.html' },
    ]
  },
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'placehold.co' },
      { protocol: 'https', hostname: 'via.placeholder.com' },
    ],
  },
}

module.exports = nextConfig
