const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(express.json({ limit: '10mb' }));

// Disable server timeouts so long renders aren't cut off.
const PORT = process.env.PORT || 8080;
const TOTAL_DURATION = 480; // seconds
const FPS = 30;
const ALLOWED_FORMATS = {
  landscape: { width: 1920, height: 1080 },
  portrait:  { width: 1080, height: 1920 },
};

app.get('/', (req, res) => {
  res.json({ status: 'running' });
});

async function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const curl = spawn('curl', ['-sSL', '-o', destPath, url]);
    curl.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`curl exited with code ${code} for ${url}`));
    });
    curl.on('error', reject);
  });
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    console.log(`[ffmpeg] ${args.join(' ')}`);
    const ff = spawn('ffmpeg', args);
    let stderr = '';
    ff.stderr.on('data', (d) => { stderr += d.toString(); });
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-2000)}`));
    });
    ff.on('error', reject);
  });
}

app.post('/render', async (req, res) => {
  const jobId = uuidv4();
  const workDir = path.join(os.tmpdir(), `video-stitcher-${jobId}`);
  fs.mkdirSync(workDir, { recursive: true });

  console.log(`[${jobId}] render started`);

  try {
    const { images, audio_url, format = 'landscape' } = req.body;

    if (!Array.isArray(images) || images.length === 0) {
      throw new Error('images must be a non-empty array');
    }
    if (images.length > 60) {
      throw new Error('maximum 60 images allowed');
    }
    if (!audio_url) {
      throw new Error('audio_url is required');
    }
    if (!ALLOWED_FORMATS[format]) {
      throw new Error('format must be "landscape" (1920x1080) or "portrait" (1080x1920)');
    }

    const { width, height } = ALLOWED_FORMATS[format];
    const perImageDuration = TOTAL_DURATION / images.length;
    console.log(`[${jobId}] ${images.length} images, ${perImageDuration.toFixed(3)}s each, ${format} (${width}x${height})`);

    // Download images
    const imagePaths = [];
    for (let i = 0; i < images.length; i++) {
      const imgPath = path.join(workDir, `img_${String(i).padStart(4, '0')}.input`);
      console.log(`[${jobId}] downloading image ${i + 1}/${images.length}`);
      await downloadFile(images[i], imgPath);
      imagePaths.push(imgPath);
    }

    // Download audio
    const audioPath = path.join(workDir, 'audio.input');
    console.log(`[${jobId}] downloading audio`);
    await downloadFile(audio_url, audioPath);

    // Resize each image to target resolution with letterbox padding
    const resizedPaths = [];
    for (let i = 0; i < imagePaths.length; i++) {
      const out = path.join(workDir, `resized_${String(i).padStart(4, '0')}.png`);
      console.log(`[${jobId}] resizing image ${i + 1}/${imagePaths.length}`);
      await runFfmpeg([
        '-y',
        '-i', imagePaths[i],
        '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`,
        out,
      ]);
      resizedPaths.push(out);
    }

    // Build concat list with per-image duration
    const concatListPath = path.join(workDir, 'concat.txt');
    const lines = [];
    for (const p of resizedPaths) {
      lines.push(`file '${p}'`);
      lines.push(`duration ${perImageDuration}`);
    }
    // ffmpeg concat demuxer requires the last file repeated without duration
    lines.push(`file '${resizedPaths[resizedPaths.length - 1]}'`);
    fs.writeFileSync(concatListPath, lines.join('\n'));

    // Render the final video
    const outputPath = path.join(workDir, 'output.mp4');
    console.log(`[${jobId}] rendering final video`);
    await runFfmpeg([
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', concatListPath,
      '-i', audioPath,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-r', String(FPS),
      '-vf', `fps=${FPS},format=yuv420p`,
      '-c:a', 'aac',
      '-b:a', '192k',
      '-shortest',
      '-t', String(TOTAL_DURATION),
      '-movflags', '+faststart',
      outputPath,
    ]);

    console.log(`[${jobId}] render complete, sending response`);

    const stat = fs.statSync(outputPath);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename="${jobId}.mp4"`);

    const stream = fs.createReadStream(outputPath);
    stream.pipe(res);
    stream.on('close', () => {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
        console.log(`[${jobId}] cleaned up temp files`);
      } catch (e) {
        console.error(`[${jobId}] cleanup error: ${e.message}`);
      }
    });
  } catch (err) {
    console.error(`[${jobId}] error: ${err.message}`);
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    } else {
      res.end();
    }
  }
});

const server = app.listen(PORT, () => {
  console.log(`video-stitcher listening on port ${PORT}`);
});

// Disable timeouts so long renders aren't cut off
server.timeout = 0;
server.keepAliveTimeout = 0;
server.headersTimeout = 0;
server.requestTimeout = 0;
