const express = require('express');
const {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');
const dotenv = require('dotenv');
const path = require('path');
const exifParser = require('exif-parser');

let sharpModule = null;
try {
  // Static require allows Vercel NFT to trace sharp and its Linux x64 binaries.
  sharpModule = require('sharp');
} catch {
  sharpModule = null;
}

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;

const R2_REQUEST_TIMEOUT_MS = 10_000;
const IMAGE_LIST_TOTAL_TIMEOUT_MS = 25_000;
const MAX_IMAGE_LIST_PAGES = 100;
const MAX_IMAGE_LIST_OBJECTS = 50_000;
const MAX_IMAGE_LIST_ITEMS = 5_000;
const MAX_IMAGE_LIST_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_IMAGE_PAGE_LIMIT = 40;
const MAX_IMAGE_PAGE_LIMIT = 100;
const MAX_IMAGE_PAGE_FETCHES = 5;
const MAX_IMAGE_CURSOR_LENGTH = 8 * 1024;
const MAX_R2_CONTINUATION_TOKEN_LENGTH = 4 * 1024;
const EXIF_RANGE_BYTES = 256 * 1024;
const MAX_EXIF_OBJECT_BYTES = 50 * 1024 * 1024;
const IMAGE_LIST_BROWSER_TTL = 30;
const IMAGE_LIST_CDN_TTL = 300;
const IMAGE_LIST_STALE_TTL = 86_400;
const CONFIG_BROWSER_TTL = 300;
const CONFIG_CDN_TTL = 86_400;
const EXIF_BROWSER_TTL = 300;
const EXIF_CDN_TTL = 3_600;
const MEDIA_R2_TIMEOUT_MS = 20_000;
const MAX_MEDIA_OBJECT_BYTES = 35 * 1024 * 1024;
const MEDIA_IMMUTABLE_TTL = 31_536_000;
const MEDIA_CARD_WIDTH = 960;
const MEDIA_DISPLAY_WIDTH = 2048;
const MEDIA_ALLOWED_WIDTHS = new Set([480, 960, 1440, 2048]);
const MEDIA_ALLOWED_FORMATS = new Set(['webp', 'jpeg']);
const optimizableMediaExtensions = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.avif',
]);

const BUCKET_NAME = process.env.R2_BUCKET_NAME;
const IMAGE_BASE_URL = (process.env.R2_IMAGE_BASE_URL || '').replace(/\/+$/, '');
const IMAGE_DIR = normalizeImageDir(process.env.R2_IMAGE_DIR);
const IMAGE_PREFIX = IMAGE_DIR ? `${IMAGE_DIR}/` : '';
const PREVIEW_PREFIX = `${IMAGE_PREFIX}preview/`;
const MANIFEST_KEY = normalizeImageDir(process.env.R2_MANIFEST_KEY)
  || `${IMAGE_PREFIX}gallery-manifest.json`;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

const validImageExtensions = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.avif',
]);
const exifImageExtensions = new Set(['.jpg', '.jpeg']);

function loadBundledManifest() {
  if (process.env.NODE_ENV === 'test' || process.env.DISABLE_BUNDLED_MANIFEST === 'true') {
    return null;
  }
  try {
    // Static require ensures Vercel @vercel/node bundles the manifest with server.js.
    const raw = require('./data/gallery-manifest.json');
    const items = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
    if (items.length === 0) {
      return null;
    }
    return {
      ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
      items,
    };
  } catch {
    return null;
  }
}

const bundledManifest = loadBundledManifest();

const s3Client = new S3Client({
  region: process.env.R2_REGION || 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
  tls: true,
});

class ServiceError extends Error {
  constructor(message, statusCode, code, cause) {
    super(message, { cause });
    this.name = 'ServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function normalizeImageDir(value) {
  return String(value || '').replace(/^\/+|\/+$/g, '');
}

function setPublicCacheHeaders(res, browserTtl, cdnTtl, staleTtl = 0) {
  res.set('Cache-Control', `public, max-age=${browserTtl}`);
  const staleDirective = staleTtl > 0
    ? `, stale-while-revalidate=${staleTtl}`
    : '';
  res.set(
    'Vercel-CDN-Cache-Control',
    `public, max-age=${cdnTtl}${staleDirective}`
  );
}

function setNoStore(res) {
  res.set('Cache-Control', 'no-store');
}

function isNotFoundError(error) {
  return error?.name === 'NotFound'
    || error?.name === 'NoSuchKey'
    || error?.$metadata?.httpStatusCode === 404;
}

function isTimeoutError(error) {
  return error?.name === 'AbortError'
    || error?.name === 'TimeoutError'
    || error?.code === 'R2_TIMEOUT';
}

function isValidImageExtension(key) {
  return validImageExtensions.has(path.posix.extname(key).toLowerCase());
}

function isOriginalImageKey(key) {
  if (typeof key !== 'string' || !key.startsWith(IMAGE_PREFIX)) {
    return false;
  }

  const relativeKey = key.slice(IMAGE_PREFIX.length);
  if (
    !relativeKey
    || relativeKey.startsWith('preview/')
    || relativeKey.includes('/')
    || relativeKey.includes('\\')
    || relativeKey.includes('\0')
  ) {
    return false;
  }

  return isValidImageExtension(relativeKey);
}

function isPreviewImageKey(key) {
  if (typeof key !== 'string' || !key.startsWith(PREVIEW_PREFIX)) {
    return false;
  }

  const relativeKey = key.slice(PREVIEW_PREFIX.length);
  return Boolean(relativeKey)
    && !relativeKey.includes('/')
    && !relativeKey.includes('\\')
    && !relativeKey.includes('\0')
    && isValidImageExtension(relativeKey);
}

function isValidExifKey(key) {
  if (!isOriginalImageKey(key)) {
    return false;
  }

  const segments = key.split('/');
  return !segments.some((segment) => segment === '.' || segment === '..');
}

function isExifSupportedKey(key) {
  return exifImageExtensions.has(path.posix.extname(key).toLowerCase());
}

function isOptimizableMediaKey(key) {
  if (!isValidExifKey(key)) {
    return false;
  }
  return optimizableMediaExtensions.has(path.posix.extname(key).toLowerCase());
}

function canOptimizeMedia() {
  return Boolean(sharpModule) && process.env.DISABLE_MEDIA_OPTIMIZER !== 'true';
}

function buildMediaUrl(key, width, format = 'webp') {
  return `/media?key=${encodeURIComponent(key)}&w=${width}&f=${format}`;
}

function parseMediaParams(query) {
  const params = query && typeof query === 'object' ? query : {};
  const key = typeof params.key === 'string' ? params.key : '';
  if (!isOptimizableMediaKey(key)) {
    throw new ServiceError('Invalid media key', 400, 'INVALID_MEDIA_KEY');
  }

  const rawWidth = Array.isArray(params.w) ? params.w[0] : params.w;
  const width = Number(rawWidth);
  if (!Number.isInteger(width) || !MEDIA_ALLOWED_WIDTHS.has(width)) {
    throw new ServiceError('Invalid media width', 400, 'INVALID_MEDIA_WIDTH');
  }

  const rawFormat = Array.isArray(params.f) ? params.f[0] : params.f;
  const format = rawFormat === undefined || rawFormat === ''
    ? 'webp'
    : String(rawFormat).toLowerCase();
  if (!MEDIA_ALLOWED_FORMATS.has(format)) {
    throw new ServiceError('Invalid media format', 400, 'INVALID_MEDIA_FORMAT');
  }

  return { key, width, format };
}

function getPreviewKey(key) {
  return `${PREVIEW_PREFIX}${path.posix.basename(key)}`;
}

function getPublicUrl(key) {
  const encodedKey = key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${IMAGE_BASE_URL}/${encodedKey}`;
}

function invalidPagination(message) {
  return new ServiceError(message, 400, 'INVALID_IMAGE_PAGINATION');
}

function encodeImageCursor(continuationToken) {
  return Buffer.from(JSON.stringify({
    v: 1,
    prefix: IMAGE_PREFIX,
    token: continuationToken,
  })).toString('base64url');
}

function decodeImageCursor(cursor) {
  if (
    typeof cursor !== 'string'
    || cursor.length === 0
    || cursor.length > MAX_IMAGE_CURSOR_LENGTH
    || !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    throw invalidPagination('Invalid cursor');
  }

  try {
    const decoded = Buffer.from(cursor, 'base64url');
    if (
      decoded.length === 0
      || decoded.length > MAX_IMAGE_CURSOR_LENGTH
      || decoded.toString('base64url') !== cursor
    ) {
      throw invalidPagination('Invalid cursor');
    }

    const payload = JSON.parse(decoded.toString('utf8'));
    const keys = payload && typeof payload === 'object' && !Array.isArray(payload)
      ? Object.keys(payload).sort()
      : [];
    if (
      keys.length !== 3
      || keys[0] !== 'prefix'
      || keys[1] !== 'token'
      || keys[2] !== 'v'
      || payload.v !== 1
      || payload.prefix !== IMAGE_PREFIX
      || typeof payload.token !== 'string'
      || payload.token.length === 0
      || payload.token.length > MAX_R2_CONTINUATION_TOKEN_LENGTH
    ) {
      throw invalidPagination('Invalid cursor');
    }
    return payload.token;
  } catch (error) {
    if (error instanceof ServiceError) {
      throw error;
    }
    throw invalidPagination('Invalid cursor');
  }
}

function parseImagePagination(query) {
  const params = query && typeof query === 'object' ? query : {};
  const hasLimit = Object.prototype.hasOwnProperty.call(params, 'limit');
  const hasCursor = Object.prototype.hasOwnProperty.call(params, 'cursor');

  if (!hasLimit && !hasCursor) {
    return null;
  }

  let limit = DEFAULT_IMAGE_PAGE_LIMIT;
  if (hasLimit) {
    if (
      typeof params.limit !== 'string'
      || !/^[1-9]\d{0,2}$/.test(params.limit)
      || Number(params.limit) > MAX_IMAGE_PAGE_LIMIT
    ) {
      throw invalidPagination('Invalid limit');
    }
    limit = Number(params.limit);
  }

  return {
    limit,
    continuationToken: hasCursor
      ? decodeImageCursor(params.cursor)
      : undefined,
  };
}

function createDeadline(timeoutMs = R2_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return {
    controller,
    clear: () => clearTimeout(timer),
  };
}

function normalizeR2Error(error) {
  if (isTimeoutError(error)) {
    return new ServiceError(
      'R2 request timed out',
      504,
      'R2_TIMEOUT',
      error
    );
  }
  return error;
}

async function sendR2(command, timeoutMs = R2_REQUEST_TIMEOUT_MS) {
  const deadline = createDeadline(timeoutMs);
  try {
    return await s3Client.send(command, {
      abortSignal: deadline.controller.signal,
    });
  } catch (error) {
    throw normalizeR2Error(error);
  } finally {
    deadline.clear();
  }
}

async function listAllObjects(prefix) {
  const objects = [];
  const seenContinuationTokens = new Set();
  const deadlineAt = Date.now() + IMAGE_LIST_TOTAL_TIMEOUT_MS;
  let continuationToken;
  let pageCount = 0;
  let truncated = false;

  do {
    pageCount += 1;
    if (pageCount > MAX_IMAGE_LIST_PAGES) {
      truncated = true;
      break;
    }

    const remainingTime = deadlineAt - Date.now();
    if (remainingTime <= 0) {
      if (objects.length > 0) {
        truncated = true;
        break;
      }
      throw new ServiceError(
        'R2 image listing timed out',
        504,
        'R2_TIMEOUT'
      );
    }

    let response;
    try {
      response = await sendR2(new ListObjectsV2Command({
        Bucket: BUCKET_NAME,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }), Math.min(R2_REQUEST_TIMEOUT_MS, remainingTime));
    } catch (error) {
      if (error?.code === 'R2_TIMEOUT' && objects.length > 0) {
        truncated = true;
        break;
      }
      throw error;
    }

    if (Array.isArray(response.Contents)) {
      const relevantObjects = response.Contents.filter((item) => (
        isOriginalImageKey(item?.Key) || isPreviewImageKey(item?.Key)
      ));
      objects.push(...relevantObjects);
      if (objects.length > MAX_IMAGE_LIST_OBJECTS) {
        objects.length = MAX_IMAGE_LIST_OBJECTS;
        truncated = true;
        break;
      }
    }

    if (!response.IsTruncated) {
      break;
    }

    if (!response.NextContinuationToken) {
      throw new ServiceError(
        'R2 returned a truncated listing without a continuation token',
        502,
        'INVALID_R2_PAGINATION'
      );
    }
    if (seenContinuationTokens.has(response.NextContinuationToken)) {
      throw new ServiceError(
        'R2 returned a repeated continuation token',
        502,
        'INVALID_R2_PAGINATION'
      );
    }
    seenContinuationTokens.add(response.NextContinuationToken);
    continuationToken = response.NextContinuationToken;
  } while (continuationToken);

  return { objects, truncated };
}

async function listImagePage(limit, initialContinuationToken) {
  const items = [];
  const seenContinuationTokens = new Set();
  const deadlineAt = Date.now() + IMAGE_LIST_TOTAL_TIMEOUT_MS;
  let continuationToken = initialContinuationToken;
  let pageCount = 0;

  if (continuationToken) {
    seenContinuationTokens.add(continuationToken);
  }

  while (items.length < limit && pageCount < MAX_IMAGE_PAGE_FETCHES) {
    pageCount += 1;
    const remaining = limit - items.length;
    const remainingTime = deadlineAt - Date.now();
    if (remainingTime <= 0) {
      throw new ServiceError(
        'R2 image listing timed out',
        504,
        'R2_TIMEOUT'
      );
    }
    const response = await sendR2(new ListObjectsV2Command({
      Bucket: BUCKET_NAME,
      Prefix: IMAGE_PREFIX,
      Delimiter: '/',
      MaxKeys: remaining,
      ...(continuationToken
        ? { ContinuationToken: continuationToken }
        : {}),
    }), Math.min(R2_REQUEST_TIMEOUT_MS, remainingTime));
    const originalKeys = Array.isArray(response.Contents)
      ? response.Contents
        .map((item) => item?.Key)
        .filter(isOriginalImageKey)
      : [];

    if (originalKeys.length > remaining) {
      throw new ServiceError(
        'R2 returned more objects than requested',
        502,
        'INVALID_R2_PAGINATION'
      );
    }

    items.push(...originalKeys.map((key) => ({
      key,
      original: getPublicUrl(key),
      thumbnail: getPublicUrl(getPreviewKey(key)),
    })));

    if (!response.IsTruncated) {
      return {
        items,
        nextCursor: null,
        truncated: false,
      };
    }

    const nextContinuationToken = response.NextContinuationToken;
    if (
      typeof nextContinuationToken !== 'string'
      || nextContinuationToken.length === 0
      || nextContinuationToken.length > MAX_R2_CONTINUATION_TOKEN_LENGTH
    ) {
      throw new ServiceError(
        'R2 returned a truncated listing without a valid continuation token',
        502,
        'INVALID_R2_PAGINATION'
      );
    }
    if (seenContinuationTokens.has(nextContinuationToken)) {
      throw new ServiceError(
        'R2 returned a repeated continuation token',
        502,
        'INVALID_R2_PAGINATION'
      );
    }
    seenContinuationTokens.add(nextContinuationToken);
    continuationToken = nextContinuationToken;
  }

  return {
    items,
    nextCursor: encodeImageCursor(continuationToken),
    truncated: true,
  };
}

function buildImageList(objects) {
  const keys = new Set(
    objects
      .map((item) => item?.Key)
      .filter((key) => typeof key === 'string')
  );

  const originalKeys = objects
    .map((item) => item?.Key)
    .filter(isOriginalImageKey);
  const images = [];
  let responseBytes = 2;
  let truncated = false;

  for (const key of originalKeys) {
    const original = getPublicUrl(key);
    const previewKey = getPreviewKey(key);
    const image = {
      key,
      original,
      thumbnail: keys.has(previewKey)
        ? getPublicUrl(previewKey)
        : original,
    };
    const imageBytes = Buffer.byteLength(JSON.stringify(image));
    const separatorBytes = images.length > 0 ? 1 : 0;

    if (
      images.length >= MAX_IMAGE_LIST_ITEMS
      || responseBytes + separatorBytes + imageBytes
        > MAX_IMAGE_LIST_RESPONSE_BYTES
    ) {
      truncated = true;
      break;
    }

    images.push(image);
    responseBytes += separatorBytes + imageBytes;
  }

  return { images, truncated };
}

async function bodyToBuffer(body, maxBytes, abortController) {
  if (!body) {
    return Buffer.alloc(0);
  }

  const chunks = [];
  let totalBytes = 0;

  try {
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxBytes) {
        abortController.abort();
        throw new ServiceError(
          'Image is too large to parse safely',
          413,
          'EXIF_OBJECT_TOO_LARGE'
        );
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof ServiceError) {
      throw error;
    }
    throw normalizeR2Error(error);
  }

  return Buffer.concat(chunks, totalBytes);
}

async function getObjectBuffer(key, options = {}) {
  const {
    range,
    maxBytes = MAX_EXIF_OBJECT_BYTES,
    timeoutMs = R2_REQUEST_TIMEOUT_MS,
  } = options;
  const deadline = createDeadline(timeoutMs);

  try {
    const response = await s3Client.send(new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: key,
      ...(range ? { Range: range } : {}),
    }), {
      abortSignal: deadline.controller.signal,
    });

    if (
      Number.isFinite(response.ContentLength)
      && response.ContentLength > maxBytes
    ) {
      deadline.controller.abort();
      throw new ServiceError(
        'Image is too large to parse safely',
        413,
        'EXIF_OBJECT_TOO_LARGE'
      );
    }

    return await bodyToBuffer(
      response.Body,
      maxBytes,
      deadline.controller
    );
  } catch (error) {
    if (error instanceof ServiceError) {
      throw error;
    }
    if (isNotFoundError(error)) {
      throw new ServiceError('Image not found', 404, 'IMAGE_NOT_FOUND', error);
    }
    throw normalizeR2Error(error);
  } finally {
    deadline.clear();
  }
}

function normalizeExifText(value) {
  if (typeof value !== 'string') {
    return undefined;
  }
  const cleaned = value.replace(/\0/g, '').trim();
  return cleaned || undefined;
}

function parseExifData(imageBuffer) {
  const parser = exifParser.create(imageBuffer);
  const parsed = parser.parse();
  const exifData = parsed.tags || {};
  const result = {
    FNumber: exifData.FNumber,
    ExposureTime: exifData.ExposureTime,
    ISO: exifData.ISO,
  };

  // Never forward GPS coordinates or device serial numbers to public clients.
  const make = normalizeExifText(exifData.Make);
  const model = normalizeExifText(exifData.Model);
  const lensModel = normalizeExifText(exifData.LensModel);
  if (make) result.Make = make;
  if (model) result.Model = model;
  if (lensModel) result.LensModel = lensModel;
  if (Number.isFinite(exifData.FocalLength) && exifData.FocalLength > 0) {
    result.FocalLength = exifData.FocalLength;
  }
  if (
    Number.isFinite(exifData.FocalLengthIn35mmFormat)
    && exifData.FocalLengthIn35mmFormat > 0
  ) {
    result.FocalLengthIn35mmFormat = exifData.FocalLengthIn35mmFormat;
  }
  const rawTimestamp = exifData.DateTimeOriginal || exifData.CreateDate;
  if (Number.isFinite(rawTimestamp) && rawTimestamp > 0) {
    result.DateTimeOriginal = rawTimestamp;
  }
  if (
    parsed.imageSize
    && Number.isFinite(parsed.imageSize.width)
    && Number.isFinite(parsed.imageSize.height)
    && parsed.imageSize.width > 0
    && parsed.imageSize.height > 0
  ) {
    result.ImageWidth = parsed.imageSize.width;
    result.ImageHeight = parsed.imageSize.height;
  }

  return result;
}

async function getExifData(key) {
  const partialBuffer = await getObjectBuffer(key, {
    range: `bytes=0-${EXIF_RANGE_BYTES - 1}`,
    maxBytes: EXIF_RANGE_BYTES,
  });

  try {
    return parseExifData(partialBuffer);
  } catch (partialParseError) {
    const fullBuffer = await getObjectBuffer(key, {
      maxBytes: MAX_EXIF_OBJECT_BYTES,
    });
    try {
      return parseExifData(fullBuffer);
    } catch (fullParseError) {
      throw new ServiceError(
        'Unable to parse EXIF data',
        422,
        'EXIF_PARSE_FAILED',
        fullParseError
      );
    }
  }
}

function sendRouteError(res, error, fallbackMessage) {
  setNoStore(res);
  const statusCode = error?.statusCode
    || (isNotFoundError(error) ? 404 : 500);
  console.error(fallbackMessage, {
    code: error?.code || error?.name,
    statusCode,
    message: error?.message,
  });
  res.status(statusCode).send(fallbackMessage);
}

async function renderOptimizedMedia(key, width, format) {
  if (!sharpModule || !BUCKET_NAME) {
    throw new ServiceError(
      'Image optimizer unavailable',
      503,
      'MEDIA_OPTIMIZER_UNAVAILABLE'
    );
  }
  const sourceBuffer = await getObjectBuffer(key, {
    maxBytes: MAX_MEDIA_OBJECT_BYTES,
    timeoutMs: MEDIA_R2_TIMEOUT_MS,
  });

  try {
    let pipeline = sharpModule(sourceBuffer, {
      failOn: 'none',
      limitInputPixels: 120_000_000,
    })
      .rotate()
      .resize({
        width,
        withoutEnlargement: true,
        fit: 'inside',
      });

    if (format === 'jpeg') {
      pipeline = pipeline.jpeg({
        quality: width >= 1440 ? 86 : 82,
        progressive: true,
        mozjpeg: true,
      });
    } else {
      pipeline = pipeline.webp({
        quality: width >= 1440 ? 85 : 82,
        effort: 4,
      });
    }

    return await pipeline.toBuffer();
  } catch (error) {
    throw new ServiceError(
      'Unable to optimize image',
      502,
      'MEDIA_TRANSFORM_FAILED',
      error
    );
  }
}

function hydrateManifestItem(item) {
  if (!IMAGE_BASE_URL || !item || typeof item.key !== 'string' || !item.key) {
    return item;
  }
  const original = getPublicUrl(item.key);
  if (canOptimizeMedia() && isOptimizableMediaKey(item.key)) {
    return {
      ...item,
      original,
      thumbnail: buildMediaUrl(item.key, MEDIA_CARD_WIDTH, 'webp'),
      display: buildMediaUrl(item.key, MEDIA_DISPLAY_WIDTH, 'webp'),
    };
  }
  const thumbnail = item.hasPreview === false
    ? original
    : getPublicUrl(getPreviewKey(item.key));
  return {
    ...item,
    original,
    thumbnail,
  };
}

function listManifestPage(items, limit, continuationToken) {
  let offset = 0;
  if (continuationToken !== undefined) {
    const match = /^manifest:(\d+)$/.exec(continuationToken);
    if (!match) {
      throw invalidPagination('Invalid cursor');
    }
    offset = Number(match[1]);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) {
      throw invalidPagination('Invalid cursor');
    }
  }

  const pageItems = items
    .slice(offset, offset + limit)
    .map(hydrateManifestItem);
  const nextOffset = offset + pageItems.length;
  const hasMore = nextOffset < items.length;

  return {
    items: pageItems,
    nextCursor: hasMore ? encodeImageCursor(`manifest:${nextOffset}`) : null,
    truncated: hasMore,
  };
}

app.use(express.static('public'));

app.get('/images', async (req, res) => {
  let pagination;
  try {
    pagination = parseImagePagination(req.query);
  } catch (error) {
    setNoStore(res);
    return res.status(400).send(error.message);
  }

  try {
    if (bundledManifest && bundledManifest.items.length > 0) {
      setPublicCacheHeaders(
        res,
        IMAGE_LIST_BROWSER_TTL,
        IMAGE_LIST_CDN_TTL,
        IMAGE_LIST_STALE_TTL
      );
      if (pagination) {
        return res.json(
          listManifestPage(
            bundledManifest.items,
            pagination.limit,
            pagination.continuationToken
          )
        );
      }
      return res.json(bundledManifest.items.map(hydrateManifestItem));
    }

    if (pagination) {
      const page = await listImagePage(
        pagination.limit,
        pagination.continuationToken
      );
      setPublicCacheHeaders(
        res,
        IMAGE_LIST_BROWSER_TTL,
        IMAGE_LIST_CDN_TTL,
        IMAGE_LIST_STALE_TTL
      );
      return res.json(page);
    }

    const listing = await listAllObjects(IMAGE_PREFIX);
    const imageList = buildImageList(listing.objects);
    if (listing.truncated || imageList.truncated) {
      res.set('X-Gallery-Truncated', 'true');
    }
    setPublicCacheHeaders(
      res,
      IMAGE_LIST_BROWSER_TTL,
      IMAGE_LIST_CDN_TTL,
      IMAGE_LIST_STALE_TTL
    );
    res.json(imageList.images);
  } catch (error) {
    sendRouteError(res, error, 'Error loading images');
  }
});

app.get('/media', async (req, res) => {
  let mediaParams;
  try {
    mediaParams = parseMediaParams(req.query);
  } catch (error) {
    setNoStore(res);
    return res.status(400).send(error.message);
  }

  try {
    const outputBuffer = await renderOptimizedMedia(
      mediaParams.key,
      mediaParams.width,
      mediaParams.format
    );
    res.set(
      'Content-Type',
      mediaParams.format === 'jpeg' ? 'image/jpeg' : 'image/webp'
    );
    res.set('Cache-Control', `public, max-age=${MEDIA_IMMUTABLE_TTL}, immutable`);
    res.set(
      'Vercel-CDN-Cache-Control',
      `public, max-age=${MEDIA_IMMUTABLE_TTL}, immutable`
    );
    res.set('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(outputBuffer);
  } catch (error) {
    return sendRouteError(res, error, 'Error optimizing media');
  }
});

app.get('/exif/:key', async (req, res) => {
  const key = req.params.key;
  if (!isValidExifKey(key)) {
    setNoStore(res);
    return res.status(400).send('Invalid image key');
  }

  if (!isExifSupportedKey(key)) {
    setPublicCacheHeaders(
      res,
      EXIF_BROWSER_TTL,
      EXIF_CDN_TTL,
      EXIF_CDN_TTL
    );
    return res.json({});
  }

  try {
    const exifData = await getExifData(key);
    setPublicCacheHeaders(
      res,
      EXIF_BROWSER_TTL,
      EXIF_CDN_TTL,
      EXIF_CDN_TTL
    );
    return res.json(exifData);
  } catch (error) {
    return sendRouteError(res, error, 'Error getting EXIF data');
  }
});

app.get('/manifest', async (req, res) => {
  if (BUCKET_NAME && MANIFEST_KEY) {
    try {
      const buffer = await getObjectBuffer(MANIFEST_KEY, {
        maxBytes: MAX_MANIFEST_BYTES,
      });
      const payload = JSON.parse(buffer.toString('utf8'));
      setPublicCacheHeaders(
        res,
        IMAGE_LIST_BROWSER_TTL,
        IMAGE_LIST_CDN_TTL,
        IMAGE_LIST_STALE_TTL
      );
      return res.json(payload);
    } catch (error) {
      if (!isNotFoundError(error) && error?.code !== 'IMAGE_NOT_FOUND') {
        return sendRouteError(res, error, 'Error loading gallery manifest');
      }
    }
  }

  if (bundledManifest) {
    setPublicCacheHeaders(
      res,
      IMAGE_LIST_BROWSER_TTL,
      IMAGE_LIST_CDN_TTL,
      IMAGE_LIST_STALE_TTL
    );
    return res.json({
      ...bundledManifest,
      items: bundledManifest.items.map(hydrateManifestItem),
    });
  }

  setPublicCacheHeaders(res, 60, 300, 600);
  return res.status(404).send('Manifest not found');
});

app.get('/config', (req, res) => {
  setPublicCacheHeaders(
    res,
    CONFIG_BROWSER_TTL,
    CONFIG_CDN_TTL,
    CONFIG_CDN_TTL
  );
  res.json({ IMAGE_BASE_URL });
});

if (require.main === module) {
  app.listen(port, () => {
    console.log(`Server is running on http://localhost:${port}`);
  });
}

module.exports = app;
module.exports._test = {
  EXIF_RANGE_BYTES,
  buildImageList,
  buildMediaUrl,
  canOptimizeMedia,
  decodeImageCursor,
  encodeImageCursor,
  getExifData,
  getPreviewKey,
  hydrateManifestItem,
  isExifSupportedKey,
  isOptimizableMediaKey,
  isOriginalImageKey,
  isPreviewImageKey,
  isValidExifKey,
  listAllObjects,
  listImagePage,
  listManifestPage,
  normalizeImageDir,
  parseImagePagination,
  parseExifData,
  parseMediaParams,
  renderOptimizedMedia,
};
