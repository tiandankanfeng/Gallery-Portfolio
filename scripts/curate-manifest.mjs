#!/usr/bin/env node
/**
 * 路线 A · 暗房胶片馆自动策展与隐私审计脚本
 *
 * 用法：
 *   npm run curate                      # 扫描 R2，审计 GPS，提取完整 EXIF/尺寸/胶片，增量合并生成 public/gallery-manifest.json
 *   npm run curate -- --include-inbox   # 包含微信存图 / AI 修图等非相机素材
 *   npm run curate -- --upload-manifest # 生成并上传 gallery-manifest.json 至 R2（需写权限，配合 /manifest 接口）
 *   npm run curate -- --help
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dotenv = require('dotenv');
const {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} = require('@aws-sdk/client-s3');
const exifParser = require('exif-parser');

dotenv.config();

const EXIF_RANGE_BYTES = 256 * 1024;
const VALID_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif']);
const JPEG_EXTS = new Set(['.jpg', '.jpeg']);

const FILM_PREFIX_MAP = [
  [/^135ne\b/i, '135 NE'],
  [/^fxn\b/i, 'FXN R'],
  [/^grdr\b/i, 'GRD R'],
  [/^ccdr\b/i, 'CCD R'],
  [/^fqs\b/i, 'FQS'],
  [/^dqs\b/i, 'DQS'],
  [/^cpm35\b/i, 'CPM 35'],
  [/^classic\b/i, 'Classic U'],
  [/^inst\b/i, 'Inst C'],
  [/^dclassic\b/i, 'D Classic'],
  [/^dfun\b/i, 'D FunS'],
  [/^nt16\b/i, 'NT16'],
  [/^s67\b/i, 'S 67'],
];

function parseArgs(argv) {
  const args = new Set(argv);
  const outIdx = argv.indexOf('--out');
  return {
    help: args.has('--help') || args.has('-h'),
    includeInbox: args.has('--include-inbox'),
    uploadManifest: args.has('--upload-manifest'),
    outPath: outIdx >= 0 && argv[outIdx + 1]
      ? argv[outIdx + 1]
      : path.resolve('data/gallery-manifest.json'),
  };
}

function normalizeDir(value) {
  return String(value || '').replace(/^\/+|\/+$/g, '');
}

function encodePublicUrl(baseUrl, key) {
  const encodedKey = key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${baseUrl.replace(/\/+$/, '')}/${encodedKey}`;
}

function isClutter(filename) {
  return /_\.pic\./i.test(filename)
    || /^AILab Tools/i.test(filename)
    || /^Photo (Editor|from AILab)/i.test(filename)
    || /^Image from AILab/i.test(filename)
    || /^AgACAg[A-Za-z0-9_-]{12,}/i.test(filename);
}

function detectFilm(filename) {
  for (const [pattern, label] of FILM_PREFIX_MAP) {
    if (pattern.test(filename)) return label;
  }
  if (/^(IMG|DSC|DSCF|R00|PXL)_/i.test(filename)) return '相机原片';
  if (isClutter(filename)) return '随手存';
  return '';
}

function detectDateFromFilename(filename) {
  const full = filename.match(/(20\d{2})[-_](\d{2})[-_](\d{2})[ T_-](\d{2})(\d{2})(\d{2})?/);
  if (full) {
    return `${full[1]}-${full[2]}-${full[3]}T${full[4]}:${full[5]}:${full[6] || '00'}`;
  }
  const dateOnly = filename.match(/(20\d{2})[-_](\d{2})[-_](\d{2})/);
  if (dateOnly) {
    return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00`;
  }
  return '';
}

function formatShutter(exp) {
  const n = Number(exp);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n < 1 ? `1/${Math.round(1 / n)}s` : `${Number(n.toFixed(1))}s`;
}

function formatAperture(f) {
  const n = Number(f);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `f/${Number.isInteger(n) ? n : n.toFixed(1).replace(/\.0$/, '')}`;
}

function exifUnixToIso(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

async function streamToBuffer(body) {
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function loadExistingManifest(filePath) {
  try {
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
    const list = Array.isArray(raw) ? raw : raw?.items || [];
    return new Map(list.map((item) => [item.key || item.id, item]));
  } catch {
    return new Map();
  }
}

async function runWithConcurrency(items, limit, worker) {
  let cursor = 0;
  const results = new Array(items.length);
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`
暗房胶片馆 · 路线 A 自动策展与 GPS 审计脚本

用法:
  npm run curate                        扫描 R2 生成/合并 public/gallery-manifest.json
  npm run curate -- --include-inbox     保留微信存图 / AI 修图素材（默认标记过滤）
  npm run curate -- --upload-manifest   同时上传 gallery-manifest.json 到 R2
  npm run curate -- --out <path>        自定义输出路径
`);
    return;
  }

  const bucket = process.env.R2_BUCKET_NAME;
  const baseUrl = process.env.R2_IMAGE_BASE_URL;
  const dir = normalizeDir(process.env.R2_IMAGE_DIR);
  const prefix = dir ? `${dir}/` : '';
  const previewPrefix = `${prefix}preview/`;

  if (!bucket || !baseUrl || !process.env.R2_ENDPOINT) {
    console.error('缺少必需的 R2 环境变量（R2_BUCKET_NAME / R2_IMAGE_BASE_URL / R2_ENDPOINT）。请检查 .env 文件。');
    process.exitCode = 1;
    return;
  }

  const s3 = new S3Client({
    region: process.env.R2_REGION || 'auto',
    endpoint: process.env.R2_ENDPOINT,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
    tls: true,
  });

  console.log(`正在扫描 R2 桶 ${bucket}/${prefix} ...`);
  const originals = [];
  const previews = new Set();
  let token;

  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: token,
    }));
    for (const obj of res.Contents || []) {
      const key = obj?.Key;
      if (!key) continue;
      const ext = path.posix.extname(key).toLowerCase();
      if (!VALID_EXTS.has(ext)) continue;
      if (key.startsWith(previewPrefix)) {
        const rel = key.slice(previewPrefix.length);
        if (rel && !rel.includes('/')) previews.add(rel);
      } else {
        const rel = key.slice(prefix.length);
        if (rel && !rel.includes('/')) {
          originals.push({ key, filename: rel, lastModified: obj.LastModified });
        }
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);

  console.log(`共发现 ${originals.length} 张原图，${previews.size} 张预览图。开始解析 EXIF 与隐私审计...`);

  const existingMap = await loadExistingManifest(opts.outPath);
  const gpsExposedKeys = [];

  const entries = await runWithConcurrency(originals, 6, async ({ key, filename, lastModified }) => {
    const prev = existingMap.get(key) || {};
    const ext = path.posix.extname(filename).toLowerCase();
    const inbox = isClutter(filename);
    const film = prev.film || detectFilm(filename);
    let width = prev.width || 0;
    let height = prev.height || 0;
    let capturedAt = prev.capturedAt || '';
    let camera = prev.camera || '';
    let exif = prev.exif || null;

    if (JPEG_EXTS.has(ext)) {
      try {
        const res = await s3.send(new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          Range: `bytes=0-${EXIF_RANGE_BYTES - 1}`,
        }));
        const buf = await streamToBuffer(res.Body);
        const parsed = exifParser.create(buf).parse();
        const tags = parsed.tags || {};

        if (tags.GPSLatitude != null || tags.GPSLongitude != null) {
          gpsExposedKeys.push(key);
        }

        if (parsed.imageSize?.width > 0 && parsed.imageSize?.height > 0) {
          const rot = tags.Orientation === 6 || tags.Orientation === 8;
          width = rot ? parsed.imageSize.height : parsed.imageSize.width;
          height = rot ? parsed.imageSize.width : parsed.imageSize.height;
        }

        const exifDate = exifUnixToIso(tags.DateTimeOriginal || tags.CreateDate);
        if (exifDate) capturedAt = exifDate;

        if (typeof tags.Model === 'string' && tags.Model.trim()) {
          camera = tags.Model.replace(/\0/g, '').trim();
        }

        const aperture = formatAperture(tags.FNumber);
        const shutter = formatShutter(tags.ExposureTime);
        const focal = tags.FocalLengthIn35mmFormat
          ? `${Math.round(tags.FocalLengthIn35mmFormat)}mm`
          : (tags.FocalLength ? `${Number(tags.FocalLength.toFixed(1))}mm` : '');
        const iso = tags.ISO ? String(tags.ISO) : '';

        if (aperture || shutter || iso || focal || camera) {
          exif = {
            ...(camera ? { Model: camera } : {}),
            ...(focal ? { focal } : {}),
            ...(aperture ? { aperture } : {}),
            ...(shutter ? { shutter } : {}),
            ...(iso ? { iso } : {}),
          };
        }
      } catch {
        // Non-EXIF or truncated header JPEG safely falls back to filename metadata.
      }
    }

    if (!capturedAt) {
      capturedAt = detectDateFromFilename(filename)
        || (lastModified ? new Date(lastModified).toISOString().slice(0, 19) : '');
    }

    const hasPreview = previews.has(filename);
    const originalUrl = encodePublicUrl(baseUrl, key);
    const thumbnailUrl = hasPreview
      ? encodePublicUrl(baseUrl, `${previewPrefix}${filename}`)
      : originalUrl;

    return {
      id: prev.id || key,
      key,
      original: originalUrl,
      thumbnail: thumbnailUrl,
      ...(width > 0 && height > 0 ? { width, height } : {}),
      ...(prev.title ? { title: prev.title } : {}),
      ...(prev.story || prev.caption ? { story: prev.story || prev.caption } : {}),
      ...(prev.city ? { city: prev.city } : {}),
      ...(film ? { film } : {}),
      ...(capturedAt ? { capturedAt, year: capturedAt.slice(0, 4) } : {}),
      ...(camera ? { camera } : {}),
      ...(exif ? { exif } : {}),
      ...(Array.isArray(prev.palette) && prev.palette.length ? { palette: prev.palette } : {}),
      ...(prev.lqip ? { lqip: prev.lqip } : {}),
      ...(prev.featured ? { featured: true } : {}),
      ...(inbox ? { inbox: true } : {}),
      ...(prev.alt ? { alt: prev.alt } : {}),
    };
  });

  const filtered = opts.includeInbox
    ? entries
    : entries.filter((item) => !item.inbox);

  filtered.sort((a, b) => (b.capturedAt || '').localeCompare(a.capturedAt || ''));

  const payload = {
    generatedAt: new Date().toISOString(),
    total: filtered.length,
    items: filtered,
  };

  await fs.mkdir(path.dirname(opts.outPath), { recursive: true });
  await fs.writeFile(opts.outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  console.log(`\n✓ 已生成清单：${opts.outPath}（共 ${filtered.length} 个精选瞬间，按拍摄时间倒序排列）`);
  if (!opts.includeInbox && entries.length !== filtered.length) {
    console.log(`  已自动过滤 ${entries.length - filtered.length} 张非相机杂图（如需保留请加 --include-inbox）`);
  }

  if (gpsExposedKeys.length > 0) {
    console.warn(`\n⚠️  隐私告警：检测到 ${gpsExposedKeys.length} 张公网原图仍包含精确 GPS 坐标！`);
    gpsExposedKeys.slice(0, 10).forEach((k) => console.warn(`   - ${k}`));
    if (gpsExposedKeys.length > 10) {
      console.warn(`   ... 以及另外 ${gpsExposedKeys.length - 10} 张`);
    }
    console.warn('   建议在重新上传前使用 exiftool -gps:all= 或 sharp 剥离公开照片的 GPS 元数据。');
  } else {
    console.log('✓ 隐私检查通过：未在 JPEG 原图中发现公开 GPS 坐标。');
  }

  if (opts.uploadManifest) {
    const manifestKey = normalizeDir(process.env.R2_MANIFEST_KEY) || `${prefix}gallery-manifest.json`;
    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: manifestKey,
      Body: JSON.stringify(payload),
      ContentType: 'application/json; charset=utf-8',
      CacheControl: 'public, max-age=300, stale-while-revalidate=86400',
    }));
    console.log(`✓ 已上传清单到 R2：${bucket}/${manifestKey}（在 public/index.html 启用 <meta name="gallery-manifest" content="/manifest" /> 即可生效）`);
  }
}

main().catch((err) => {
  console.error('策展脚本执行失败：', err);
  process.exitCode = 1;
});
