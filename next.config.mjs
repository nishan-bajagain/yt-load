/** @type {import('next').NextConfig} */
const nextConfig = {
  // Keep native Node.js modules (FFmpeg, worker threads, streams) out of the webpack bundle.
  // Required for ytdl-core's BotGuard worker thread and fluent-ffmpeg binary resolution.
  serverExternalPackages: [
    'fluent-ffmpeg',
    'ffmpeg-static',
    'youtubei.js',
    '@distube/ytdl-core',
    'meriyah',
    'undici',
  ],

  // Ensure Vercel's Output File Tracer bundles the native ffmpeg binary and ytdl-core worker files.
  outputFileTracingIncludes: {
    '/api/download': [
      './node_modules/ffmpeg-static/**/*',
      './node_modules/@distube/ytdl-core/dist/**/*',
    ],
    '/api/info': [
      './node_modules/@distube/ytdl-core/dist/**/*',
    ],
  },

  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'i.ytimg.com' },
      { protocol: 'https', hostname: '*.ytimg.com' },
      { protocol: 'https', hostname: 'lh3.googleusercontent.com' },
      { protocol: 'https', hostname: '*.googleusercontent.com' },
    ],
  },

  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};

export default nextConfig;
