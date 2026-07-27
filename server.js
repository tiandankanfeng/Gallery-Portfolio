const express = require('express');
const {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');
const dotenv = require('dotenv');
const path = require('path');
const exifParser = require('exif-parser');

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;

const R2_REQUEST_TIMEOUT_MS = 10_000;
const IMAGE_LIST_TOTAL_TIMEOUT_MS = 25_000;
const MAX_IMAGE_LIST_PAGES = 100;
const MAX_IMAGE_LIST_OBJECTS = 50_000;
const MAX_IMAGE_LIST_ITEMS = 5_000;
const MAX_IMAGE_LIST_RESPONSE_BYTES = 8 * 1024 * 1024;
const EXIF_RANGE_BYTES = 256 * 1024;
const MAX_EXIF_OBJECT_BYTES = 50 * 1024 * 1024;
const IMAGE_LIST_BROWSER_TTL = 30;
const IMAGE_LIST_CDN_TTL = 300;
const IMAGE_LIST_STALE_TTL = 86_400;
const CONFIG_BROWSER_TTL = 300;
const CONFIG_CDN_TTL = 86_400;
const EXIF_BROWSER_TTL = 300;
const EXIF_CDN_TTL = 3_600;

const BUCKET_NAME = process.env.R2_BUCKET_NAME;
const IMAGE_BASE_URL = (process.env.R2_IMAGE_BASE_URL || '').replace(/\/+$/, '');
const IMAGE_DIR = normalizeImageDir(process.env.R2_IMAGE_DIR);
const IMAGE_PREFIX = IMAGE_DIR ? `${IMAGE_DIR}/` : '';
const PREVIEW_PREFIX = `${IMAGE_PREFIX}preview/`;

const validImageExtensions = new Set(['.jpg', '.jpeg', '.png', '.gif']);
const exifImageExtensions = new Set(['.jpg', '.jpeg']);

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

function getPreviewKey(key) {
  return `${PREVIEW_PREFIX}${path.posix.basename(key)}`;
}

function getPublicUrl(key) {
  return `${IMAGE_BASE_URL}/${key}`;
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
  } = options;
  const deadline = createDeadline();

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

function parseExifData(imageBuffer) {
  const parser = exifParser.create(imageBuffer);
  const exifData = parser.parse().tags || {};
  return {
    FNumber: exifData.FNumber,
    ExposureTime: exifData.ExposureTime,
    ISO: exifData.ISO,
  };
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

app.use(express.static('public'));

app.get('/images', async (req, res) => {
  try {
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
  getExifData,
  getPreviewKey,
  isExifSupportedKey,
  isOriginalImageKey,
  isPreviewImageKey,
  isValidExifKey,
  listAllObjects,
  normalizeImageDir,
  parseExifData,
};
