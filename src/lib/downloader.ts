import { Readable, PassThrough } from 'stream';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { v4 as uuidv4 } from 'uuid';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import { createResilientYtdl, getInnertube, getVideoMetadata, getYouTubeCookie, getYouTubeProxyFetch, resetInnertube } from './innertube';
import { Preset } from './presets';
import { progressManager } from './progress';
import { sanitizeFilename, isSafeThumbnailUrl } from './security';

// Configure FFmpeg binary path with cwd fallback for serverless bundles (Vercel)
function resolveFfmpegPath(): string | null {
  const candidate =
    typeof ffmpegStatic === 'string'
      ? ffmpegStatic
      : (ffmpegStatic as any)?.default || ffmpegStatic;

  if (typeof candidate === 'string' && fs.existsSync(candidate)) {
    return candidate;
  }
  const cwdFallback = path.join(
    process.cwd(),
    'node_modules',
    'ffmpeg-static',
    process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  );
  if (fs.existsSync(cwdFallback)) {
    return cwdFallback;
  }
  return typeof candidate === 'string' ? candidate : null;
}

const ffmpegBinary = resolveFfmpegPath();
if (ffmpegBinary) {
  ffmpeg.setFfmpegPath(ffmpegBinary);
}

export interface DownloadResult {
  stream: Readable;
  filename: string;
  mimeType: string;
  /** Exact size when known (muxed files), otherwise a bitrate-based estimate. */
  contentLength?: number;
  estimatedBytes?: number;
  cleanup?: () => Promise<void>;
}

/**
 * Downloads thumbnail from URL and writes to a temp file for FFmpeg ID3 artwork embedding.
 */
async function downloadThumbnailToTemp(url: string, id: string, videoId?: string): Promise<string | null> {
  if (!url || !isSafeThumbnailUrl(url)) return null;
  try {
    let res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;

    let contentType = (res.headers.get('content-type') || '').toLowerCase();
    // YouTube mobile/ANDROID clients return WebP URLs (?sqp=...) even with .jpg extension.
    // Fallback to clean hqdefault.jpg (real JPEG) if WebP is returned.
    if (contentType.includes('webp') && videoId) {
      const cleanJpg = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      const jpgRes = await fetch(cleanJpg, { signal: AbortSignal.timeout(10_000) });
      if (jpgRes.ok) {
        res = jpgRes;
        contentType = (res.headers.get('content-type') || '').toLowerCase();
      }
    }

    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    const arrayBuffer = await res.arrayBuffer();
    const tempPath = path.join(os.tmpdir(), `yt-load-cover-${id}.${ext}`);
    await fs.promises.writeFile(tempPath, Buffer.from(arrayBuffer));
    return tempPath;
  } catch (err) {
    console.warn('[Downloader] Failed to fetch thumbnail for artwork embedding:', err);
    return null;
  }
}

const STREAM_READY_TIMEOUT_MS = 25_000;

/** Wait for the upstream stream to become readable before handing it to FFmpeg. */
function waitForStreamReady(stream: Readable, abortSignal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error('YouTube did not start the media stream in time.')), STREAM_READY_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener('readable', onReadable);
      stream.removeListener('error', onError);
      stream.removeListener('end', onEnd);
      abortSignal?.removeEventListener('abort', onAbort);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onReadable = () => finish();
    const onError = (error: Error) => finish(error);
    const onEnd = () => finish(new Error('YouTube closed the media stream before sending data.'));
    const onAbort = () => finish(new Error('Download cancelled by the client.'));

    stream.once('readable', onReadable);
    stream.once('error', onError);
    stream.once('end', onEnd);
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    if (stream.readableLength > 0) onReadable();
  });
}

async function openReadyStream(factory: () => Readable, abortSignal?: AbortSignal): Promise<Readable> {
  const stream = factory();
  try {
    await waitForStreamReady(stream, abortSignal);
    return stream;
  } catch (error) {
    stream.destroy();
    throw error;
  }
}

const INNERTUBE_CHUNK_BYTES = 2 * 1024 * 1024; // 2MB chunks: 2x fewer round-trips while safely under GoogleVideo's >3MB 403 block

/**
 * Independent streaming engine using youtubei.js + pipelined 2MB HTTP Range chunks.
 * Validates the first 206/200 response before returning the stream so FFmpeg never
 * receives a silent 403 error.
 */
async function getInnertubeChunkedStream(
  videoId: string,
  mediaType: 'audio' | 'video',
  targetResolution?: string,
  abortSignal?: AbortSignal
): Promise<Readable> {
  const hasCookie = Boolean(getYouTubeCookie());
  let info: any = null;
  let yt: any = null;
  let lastErr: unknown = null;

  const tryClients = async (withCookie: boolean, forceFresh = false) => {
    if (forceFresh) resetInnertube();
    const instance = await getInnertube({ withCookie });
    const clients = withCookie ? (['WEB', 'IOS'] as const) : (['IOS', 'ANDROID', 'MWEB', 'WEB'] as const);
    for (const client of clients) {
      try {
        const candidate: any = await instance.getInfo(videoId, { client });
        if (candidate?.playability_status?.status === 'OK' && candidate?.streaming_data?.adaptive_formats?.length) {
          return { instance, candidate };
        }
      } catch (err) {
        lastErr = err;
      }
    }
    return null;
  };

  if (hasCookie) {
    const res = await tryClients(true);
    if (res) {
      yt = res.instance;
      info = res.candidate;
    }
  }

  if (!info) {
    for (let attempt = 0; attempt < 2 && !info; attempt += 1) {
      const res = await tryClients(false, attempt > 0);
      if (res) {
        yt = res.instance;
        info = res.candidate;
      }
    }
  }

  if (!info || !yt) {
    throw lastErr || new Error('InnerTube could not resolve a playable stream.');
  }

  let format: any = null;
  if (mediaType === 'audio') {
    format = info.chooseFormat({ type: 'audio', quality: 'best' });
  } else {
    try {
      format = info.chooseFormat({ type: 'video', quality: targetResolution || '1080p' });
    } catch {
      format = info.chooseFormat({ type: 'video', quality: 'best' });
    }
  }

  const streamUrl: string | undefined = format?.url || (await format?.decipher?.(yt.session.player));
  if (!streamUrl) {
    throw new Error(`No decipherable ${mediaType} URL found via InnerTube.`);
  }

  const fetchFn = getYouTubeProxyFetch() || fetch;
  const totalBytes = Number(format.content_length || 0);

  const fetchRange = async (start: number, end: number) => {
    const res = await fetchFn(streamUrl, {
      headers: { Range: `bytes=${start}-${end}` },
      signal: abortSignal,
    });
    if (res.status === 416) return { done: true, buf: Buffer.alloc(0), status: 416 };
    if (!res.ok && res.status !== 206) {
      throw new Error(`InnerTube CDN returned HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return { done: false, buf, status: res.status };
  };

  const firstEnd = totalBytes > 0 ? Math.min(INNERTUBE_CHUNK_BYTES - 1, totalBytes - 1) : INNERTUBE_CHUNK_BYTES - 1;
  const first = await fetchRange(0, firstEnd);
  const pass = new PassThrough();
  if (first.buf.length > 0) pass.write(first.buf);

  if (
    first.status === 200 ||
    (totalBytes > 0 && first.buf.length >= totalBytes) ||
    first.buf.length < INNERTUBE_CHUNK_BYTES
  ) {
    pass.end();
    return pass;
  }

  // Pipelined 2MB chunk pump: prefetch next chunk while writing current chunk
  (async () => {
    let offset = first.buf.length;
    try {
      const nextEnd = (off: number) =>
        totalBytes > 0 ? Math.min(off + INNERTUBE_CHUNK_BYTES - 1, totalBytes - 1) : off + INNERTUBE_CHUNK_BYTES - 1;

      let pending = fetchRange(offset, nextEnd(offset));
      while (!abortSignal?.aborted) {
        const chunk = await pending;
        if (chunk.done || chunk.buf.length === 0) break;

        offset += chunk.buf.length;
        const hasMore =
          !(chunk.buf.length < INNERTUBE_CHUNK_BYTES && totalBytes === 0) &&
          !(totalBytes > 0 && offset >= totalBytes);

        // Start fetching the next chunk immediately before awaiting stream drain
        if (hasMore && !abortSignal?.aborted) {
          pending = fetchRange(offset, nextEnd(offset));
        }

        if (!pass.write(chunk.buf)) {
          await new Promise<void>((resolve) => pass.once('drain', resolve));
        }
        if (!hasMore) break;
      }
      pass.end();
    } catch (err) {
      pass.destroy(err as Error);
    }
  })();

  return pass;
}

/**
 * Robust audio stream resolver with cookie-first fast path & multi-engine fallback:
 * 1. If YOUTUBE_COOKIE is set: authenticated Ytdl (skipPoToken for instant start)
 * 2. Cookie-free Ytdl (skipPoToken — zero BotGuard worker overhead)
 * 3. Independent InnerTube 2MB pipelined range streamer
 * 4. Cookie-free Ytdl with BotGuard PoToken
 */
async function getResilientAudioStream(videoId: string, abortSignal?: AbortSignal): Promise<Readable> {
  const downloadOptions = { quality: 'highestaudio' as const, signal: abortSignal };
  const factories: Array<() => Promise<Readable>> = [];

  if (getYouTubeCookie()) {
    factories.push(async () => {
      const ytdl = await createResilientYtdl({ withCookie: true, skipPoToken: true });
      return openReadyStream(() => ytdl.download(`https://www.youtube.com/watch?v=${videoId}`, downloadOptions), abortSignal);
    });
  }

  factories.push(
    async () => {
      const ytdl = await createResilientYtdl({ skipPoToken: true });
      return openReadyStream(() => ytdl.download(`https://www.youtube.com/watch?v=${videoId}`, downloadOptions), abortSignal);
    },
    async () => getInnertubeChunkedStream(videoId, 'audio', undefined, abortSignal),
    async () => {
      const ytdl = await createResilientYtdl();
      return openReadyStream(() => ytdl.download(`https://www.youtube.com/watch?v=${videoId}`, downloadOptions), abortSignal);
    }
  );

  let lastError: unknown = new Error('No media stream strategy was available.');
  for (const factory of factories) {
    try {
      return await factory();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function estimateAudioBytes(preset: Preset, durationSeconds: number): number | undefined {
  if (!durationSeconds || durationSeconds <= 0) return undefined;
  const bitrateKbps = preset.bitrate || (preset.format === 'flac' ? 850 : 320);
  return Math.ceil((bitrateKbps * 1000 * durationSeconds) / 8);
}

/**
 * Robust video stream resolver with cookie-first fast path & resolution-capped fallback.
 * Never silently upgrades a 480p/720p request to 4K (prevents serverless /tmp & timeout failures).
 */
async function getResilientVideoStream(videoId: string, targetResolution: string, abortSignal?: AbortSignal): Promise<Readable> {
  const downloadOptions = { signal: abortSignal };
  const targetHeight = parseInt(targetResolution.replace(/[^0-9]/g, ''), 10) || 1080;

  const ytdlAttempts: Array<{ withCookie?: boolean; skipPoToken?: boolean }> = [
    ...(getYouTubeCookie() ? [{ withCookie: true, skipPoToken: true }] : []),
    { skipPoToken: true },
    {},
  ];
  let lastError: unknown = new Error('No video stream strategy was available.');

  for (const opts of ytdlAttempts) {
    try {
      const ytdl = await createResilientYtdl(opts);
      try {
        return await openReadyStream(
          () => ytdl.download(`https://www.youtube.com/watch?v=${videoId}`, {
            filter: (f) =>
              f.hasVideo && !f.hasAudio && Boolean(f.qualityLabel && f.qualityLabel.includes(targetResolution)),
            ...downloadOptions,
          }),
          abortSignal
        );
      } catch (targetError) {
        lastError = targetError;
        // Fallback to any video stream at or below the requested resolution (never jump up to 4K)
        return await openReadyStream(
          () => ytdl.download(`https://www.youtube.com/watch?v=${videoId}`, {
            filter: (f) => {
              if (!f.hasVideo) return false;
              const h = Number(f.height || parseInt((f.qualityLabel || '').replace(/[^0-9]/g, ''), 10) || 0);
              return h > 0 && h <= targetHeight;
            },
            ...downloadOptions,
          }),
          abortSignal
        );
      }
    } catch (error) {
      lastError = error;
    }
  }

  try {
    return await getInnertubeChunkedStream(videoId, 'video', targetResolution, abortSignal);
  } catch (innertubeError) {
    lastError = innertubeError;
  }

  throw lastError;
}

function abortIfNeeded(abortSignal?: AbortSignal): void {
  if (abortSignal?.aborted) {
    throw new Error('Download cancelled by the client.');
  }
}

/**
 * Streams audio, transcodes to target format (MP3, FLAC, M4A) with metadata,
 * or passes through raw Opus bitstream.
 */
export async function processAudioDownload(
  videoId: string,
  preset: Preset,
  jobId?: string,
  abortSignal?: AbortSignal
): Promise<DownloadResult> {
  const sessionId = uuidv4();
  const currentJobId = jobId || sessionId;

  progressManager.emit({
    jobId: currentJobId,
    status: 'initializing',
    percent: 5,
    phase: 'Resolving Audio Stream',
    message: 'Connecting to high-fidelity audio engine...',
  });

  // Multi-tier resilient metadata acquisition
  const metadata = await getVideoMetadata(videoId);
  const title = metadata.title || 'audio';
  const author = metadata.author || 'YouTube';
  const duration = metadata.duration || 0;
  const thumbUrl = metadata.thumbnail;

  const safeTitle = sanitizeFilename(title, 'audio');
  const filename = `${safeTitle}.${preset.format}`;

  // Fetch audio stream and cover artwork in parallel
  const needsCover = preset.id !== 'opus-raw' && preset.format === 'mp3' && Boolean(thumbUrl);
  let nodeInStream: Readable;
  let coverPath: string | null = null;
  try {
    const [streamResult, thumbResult] = await Promise.all([
      getResilientAudioStream(videoId, abortSignal),
      needsCover ? downloadThumbnailToTemp(thumbUrl!, sessionId, videoId) : Promise.resolve(null),
    ]);
    nodeInStream = streamResult;
    coverPath = thumbResult;
  } catch (e) {
    abortIfNeeded(abortSignal);
    throw e;
  }

  // Direct OPUS passthrough
  if (preset.id === 'opus-raw') {
    progressManager.emit({
      jobId: currentJobId,
      status: 'downloading',
      percent: 50,
      phase: 'Direct Stream Passthrough',
      message: 'Streaming raw OPUS bitstream directly to client...',
    });

    let streamedBytes = 0;
    const pass = new PassThrough();

    nodeInStream.on('data', (chunk) => {
      streamedBytes += chunk.length;
      progressManager.emit({
        jobId: currentJobId,
        status: 'downloading',
        percent: 75,
        phase: 'Direct Streaming',
        bytesDownloaded: streamedBytes,
        message: `Transferred ${(streamedBytes / 1024 / 1024).toFixed(1)} MB`,
      });
    });

    nodeInStream.on('end', () => {
      progressManager.emit({
        jobId: currentJobId,
        status: 'completed',
        percent: 100,
        phase: 'Completed',
        message: 'Download ready!',
      });
    });

    nodeInStream.pipe(pass);

    return {
      stream: pass,
      filename,
      mimeType: preset.mimeType,
      estimatedBytes: estimateAudioBytes(preset, duration),
    };
  }

  progressManager.emit({
    jobId: currentJobId,
    status: 'transcoding',
    percent: 25,
    phase: 'Encoding & ID3 Tagging',
    message: `Encoding ${preset.name} with studio metadata...`,
  });

  const outStream = new PassThrough();
  const cmd = ffmpeg(nodeInStream);

  if (coverPath && preset.format === 'mp3') {
    cmd.input(coverPath)
      .outputOptions('-c:a', 'libmp3lame')
      .outputOptions('-b:a', '320k')
      .outputOptions('-map', '0:a')
      .outputOptions('-map', '1:v')
      .outputOptions('-c:v', 'mjpeg')
      .outputOptions('-id3v2_version', '3')
      .outputOptions('-metadata', `title=${title}`)
      .outputOptions('-metadata', `artist=${author}`)
      .outputOptions('-metadata', `album=${author}`)
      .outputOptions('-metadata:s:v', 'title=Album cover')
      .outputOptions('-metadata:s:v', 'comment=Cover (front)')
      .format('mp3');
  } else if (preset.format === 'mp3') {
    cmd.audioCodec('libmp3lame')
      .audioBitrate(320)
      .outputOptions('-id3v2_version', '3')
      .outputOptions('-metadata', `title=${title}`)
      .outputOptions('-metadata', `artist=${author}`)
      .outputOptions('-metadata', `album=${author}`)
      .format('mp3');
  } else if (preset.format === 'flac') {
    cmd.audioCodec('flac')
      .outputOptions('-metadata', `title=${title}`)
      .outputOptions('-metadata', `artist=${author}`)
      .format('flac');
  } else if (preset.format === 'm4a') {
    cmd.audioCodec('aac')
      .audioBitrate(256)
      .outputOptions('-metadata', `title=${title}`)
      .outputOptions('-metadata', `artist=${author}`)
      .outputOptions('-movflags', 'frag_keyframe+empty_moov')
      .format('mp4');
  }

  // Handle FFmpeg progress
  cmd.on('progress', (p) => {
    let percent = p.percent || 0;
    if (!percent && p.timemark && duration > 0) {
      const parts = p.timemark.split(':');
      if (parts.length === 3) {
        const secs = parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
        percent = Math.min(98, Math.round((secs / duration) * 100));
      }
    }
    progressManager.emit({
      jobId: currentJobId,
      status: 'transcoding',
      percent: Math.max(30, Math.min(95, Math.round(percent))),
      phase: 'DSP Transcode',
      timemark: p.timemark,
      message: `Processing audio bitstream at ${p.currentKbps || preset.bitrate || 320} kbps`,
    });
  });

  const cleanup = async () => {
    if (coverPath) {
      try {
        await fs.promises.rm(coverPath, { force: true });
      } catch (e) {
        // ignore
      }
    }
  };

  cmd.on('end', async () => {
    progressManager.emit({
      jobId: currentJobId,
      status: 'completed',
      percent: 100,
      phase: 'Completed',
      message: 'Audio transcode complete!',
    });
    await cleanup();
  });

  cmd.on('error', async (err) => {
    console.error('[FFmpeg Audio Error]:', err);
    progressManager.emit({
      jobId: currentJobId,
      status: 'error',
      percent: 0,
      phase: 'Error',
      message: `Audio encoding error: ${err.message}`,
    });
    await cleanup();
    outStream.destroy(err);
  });

  if (abortSignal) {
    abortSignal.addEventListener('abort', () => {
      try {
        cmd.kill('SIGKILL');
      } catch (e) {
        // ignore
      }
      cleanup();
    });
  }

  cmd.pipe(outStream, { end: true });

  return {
    stream: outStream,
    filename,
    mimeType: preset.mimeType,
    estimatedBytes: estimateAudioBytes(preset, duration),
    cleanup,
  };
}

/**
 * Downloads adaptive video and audio streams, muxes them into an MP4 container,
 * with automatic fallback to Ytdl if InnerTube encounters 403 or signature blocks.
 */
export async function processVideoMuxDownload(
  videoId: string,
  preset: Preset,
  jobId?: string,
  abortSignal?: AbortSignal
): Promise<DownloadResult> {
  const sessionId = uuidv4();
  const currentJobId = jobId || sessionId;

  const tempVideoPath = path.join(os.tmpdir(), `yt-load-v-${sessionId}.tmp`);
  const tempAudioPath = path.join(os.tmpdir(), `yt-load-a-${sessionId}.tmp`);
  const tempOutputPath = path.join(os.tmpdir(), `yt-load-out-${sessionId}.mp4`);

  const cleanup = async () => {
    const files = [tempVideoPath, tempAudioPath, tempOutputPath];
    for (const f of files) {
      try {
        await fs.promises.rm(f, { force: true });
      } catch (e) {
        // ignore
      }
    }
  };

  try {
    progressManager.emit({
      jobId: currentJobId,
      status: 'initializing',
      percent: 5,
      phase: 'Analyzing Video & Audio Streams',
      message: `Allocating pipeline for ${preset.resolution || 'HD'} stream...`,
    });

    const metadata = await getVideoMetadata(videoId);
    const title = metadata.title || 'video';
    const duration = metadata.duration || 0;

    const safeTitle = sanitizeFilename(title, 'video');
    const filename = `${safeTitle}.mp4`;
    const targetResolution = preset.resolution || '1080p';

    // Step 1 & 2: Download Video & Audio Streams concurrently
    progressManager.emit({
      jobId: currentJobId,
      status: 'downloading',
      percent: 20,
      phase: 'Buffering Video & Audio Streams',
      message: `Downloading ${targetResolution} video & studio audio concurrently...`,
    });

    const pipeToFile = async (streamPromise: Promise<Readable>, filePath: string) => {
      const srcStream = await streamPromise;
      const ws = fs.createWriteStream(filePath);
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          srcStream.destroy();
          ws.destroy();
          reject(new Error('Download cancelled by the client.'));
        };
        if (abortSignal?.aborted) return onAbort();
        abortSignal?.addEventListener('abort', onAbort, { once: true });

        srcStream.pipe(ws);
        srcStream.on('error', (err) => {
          abortSignal?.removeEventListener('abort', onAbort);
          ws.destroy();
          reject(err);
        });
        ws.on('finish', () => {
          abortSignal?.removeEventListener('abort', onAbort);
          resolve();
        });
        ws.on('error', (err) => {
          abortSignal?.removeEventListener('abort', onAbort);
          srcStream.destroy();
          reject(err);
        });
      });
    };

    await Promise.all([
      pipeToFile(getResilientVideoStream(videoId, targetResolution, abortSignal), tempVideoPath),
      pipeToFile(getResilientAudioStream(videoId, abortSignal), tempAudioPath),
    ]);

    // Step 3: FFmpeg Muxing
    progressManager.emit({
      jobId: currentJobId,
      status: 'muxing',
      percent: 75,
      phase: 'Hardware-Assisted MP4 Muxing',
      message: 'Packaging MP4 container (-c:v copy -c:a aac -b:a 192k)...',
    });

    await new Promise<void>((resolve, reject) => {
      const cmd = ffmpeg()
        .input(tempVideoPath)
        .input(tempAudioPath)
        .outputOptions('-c:v', 'copy')
        .outputOptions('-c:a', 'aac')
        .outputOptions('-b:a', '192k')
        .outputOptions('-movflags', '+faststart')
        .output(tempOutputPath);

      cmd.on('progress', (p) => {
        let percent = p.percent || 0;
        if (!percent && p.timemark && duration > 0) {
          const parts = p.timemark.split(':');
          if (parts.length === 3) {
            const secs = parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
            percent = Math.min(99, Math.round((secs / duration) * 100));
          }
        }
        progressManager.emit({
          jobId: currentJobId,
          status: 'muxing',
          percent: Math.max(75, Math.min(98, Math.round(percent))),
          phase: 'Muxing MP4 Container',
          timemark: p.timemark,
          message: `Packaging media container (${p.timemark || ''})`,
        });
      });

      cmd.on('end', () => {
        progressManager.emit({
          jobId: currentJobId,
          status: 'completed',
          percent: 100,
          phase: 'Completed',
          message: 'Video muxing complete!',
        });
        resolve();
      });

      cmd.on('error', (err) => {
        console.error('[FFmpeg Mux Error]:', err);
        progressManager.emit({
          jobId: currentJobId,
          status: 'error',
          percent: 0,
          phase: 'Error',
          message: `Muxing failed: ${err.message}`,
        });
        reject(err);
      });

      if (abortSignal) {
        abortSignal.addEventListener('abort', () => {
          try {
            cmd.kill('SIGKILL');
          } catch (e) {
            // ignore
          }
          cleanup();
          reject(new Error('Muxing aborted by client'));
        });
      }

      cmd.run();
    });

    const fileReadStream = fs.createReadStream(tempOutputPath);
    fileReadStream.on('close', cleanup);
    fileReadStream.on('error', cleanup);

    const outputStats = await fs.promises.stat(tempOutputPath);

    return {
      stream: fileReadStream,
      filename,
      mimeType: preset.mimeType,
      contentLength: outputStats.size,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
