const assert = require('node:assert/strict');
const Module = require('node:module');
const { Readable } = require('node:stream');
const test = require('node:test');

const routes = new Map();
const sentCommands = [];
let sendImplementation = async () => ({});
let parseImplementation = () => ({ tags: {} });
let sharpCalls = [];
let sharpOutputImplementation = async () => Buffer.from('mock-webp-bytes');

class MockCommand {
  constructor(input) {
    this.input = input;
  }
}

class GetObjectCommand extends MockCommand {}
class ListObjectsV2Command extends MockCommand {}

class S3Client {
  constructor(config) {
    this.config = config;
  }

  async send(command, options) {
    sentCommands.push({ command, options });
    return sendImplementation(command, options);
  }
}

function express() {
  return {
    use() {},
    get(route, handler) {
      routes.set(route, handler);
    },
    listen() {},
  };
}
express.static = () => function staticMiddleware() {};

const originalLoad = Module._load;
Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === 'express') {
    return express;
  }
  if (request === '@aws-sdk/client-s3') {
    return {
      GetObjectCommand,
      ListObjectsV2Command,
      S3Client,
    };
  }
  if (request === 'dotenv') {
    return { config() {} };
  }
  if (request === 'exif-parser') {
    return {
      create(buffer) {
        return {
          parse() {
            return parseImplementation(buffer);
          },
        };
      },
    };
  }
  if (request === 'sharp') {
    return function mockSharp(buffer, options) {
      const call = { buffer, options, ops: [] };
      sharpCalls.push(call);
      const chain = {
        rotate() {
          call.ops.push({ op: 'rotate' });
          return chain;
        },
        resize(resizeOpts) {
          call.ops.push({ op: 'resize', ...resizeOpts });
          return chain;
        },
        webp(webpOpts) {
          call.ops.push({ op: 'webp', ...webpOpts });
          return chain;
        },
        jpeg(jpegOpts) {
          call.ops.push({ op: 'jpeg', ...jpegOpts });
          return chain;
        },
        async toBuffer() {
          return sharpOutputImplementation(call);
        },
      };
      return chain;
    };
  }
  return originalLoad(request, parent, isMain);
};

process.env.NODE_ENV = 'test';
process.env.R2_REGION = 'auto';
process.env.R2_ENDPOINT = 'https://example.r2.cloudflarestorage.com';
process.env.R2_ACCESS_KEY_ID = 'test-access-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.R2_BUCKET_NAME = 'test-bucket';
process.env.R2_IMAGE_BASE_URL = 'https://images.example.com';
process.env.R2_IMAGE_DIR = 'gallery';

const server = require('../server.js');
Module._load = originalLoad;

function createResponse() {
  return {
    body: undefined,
    headers: new Map(),
    statusCode: 200,
    set(name, value) {
      this.headers.set(name.toLowerCase(), value);
      return this;
    },
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
}

test('GET /images paginates once, reuses the listing for previews, and preserves fields', async () => {
  sentCommands.length = 0;
  let page = 0;
  sendImplementation = async (command) => {
    assert.ok(command instanceof ListObjectsV2Command);
    page += 1;
    if (page === 1) {
      assert.equal(command.input.ContinuationToken, undefined);
      return {
        Contents: [
          { Key: 'gallery/a.jpg' },
          { Key: 'gallery/preview/a.jpg' },
          { Key: 'gallery/readme.txt' },
        ],
        IsTruncated: true,
        NextContinuationToken: 'page-2',
      };
    }
    assert.equal(command.input.ContinuationToken, 'page-2');
    return {
      Contents: [
        { Key: 'gallery/b.png' },
        { Key: 'gallery/nested/c.jpg' },
        {},
      ],
      IsTruncated: false,
    };
  };

  const res = createResponse();
  await routes.get('/images')({}, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, [
    {
      key: 'gallery/a.jpg',
      original: 'https://images.example.com/gallery/a.jpg',
      thumbnail: 'https://images.example.com/gallery/preview/a.jpg',
    },
    {
      key: 'gallery/b.png',
      original: 'https://images.example.com/gallery/b.png',
      thumbnail: 'https://images.example.com/gallery/b.png',
    },
  ]);
  assert.equal(sentCommands.length, 2);
  assert.ok(sentCommands.every(({ command }) => (
    command instanceof ListObjectsV2Command
  )));
  assert.match(
    res.headers.get('vercel-cdn-cache-control'),
    /stale-while-revalidate=86400/
  );
  assert.equal(res.headers.get('x-gallery-truncated'), undefined);
});

test('GET /images returns a stable empty list for an empty bucket', async () => {
  sentCommands.length = 0;
  sendImplementation = async () => ({
    Contents: undefined,
    IsTruncated: false,
  });

  const res = createResponse();
  await routes.get('/images')({}, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, []);
  assert.equal(sentCommands.length, 1);
});

test('GET /images supports opaque cursor pagination with bounded direct listings', async () => {
  sentCommands.length = 0;
  let page = 0;
  sendImplementation = async (command) => {
    assert.ok(command instanceof ListObjectsV2Command);
    page += 1;

    if (page === 1) {
      assert.deepEqual(command.input, {
        Bucket: 'test-bucket',
        Prefix: 'gallery/',
        Delimiter: '/',
        MaxKeys: 2,
      });
      return {
        Contents: [{ Key: 'gallery/readme.txt' }],
        IsTruncated: true,
        NextContinuationToken: 'after-readme',
      };
    }

    if (page === 2) {
      assert.equal(command.input.MaxKeys, 2);
      assert.equal(command.input.ContinuationToken, 'after-readme');
      return {
        Contents: [{ Key: 'gallery/a.jpg' }],
        IsTruncated: true,
        NextContinuationToken: 'after-a',
      };
    }

    assert.equal(command.input.MaxKeys, 1);
    assert.equal(command.input.ContinuationToken, 'after-a');
    return {
      Contents: [{ Key: 'gallery/b.png' }],
      IsTruncated: true,
      NextContinuationToken: 'after-b',
    };
  };

  const firstResponse = createResponse();
  await routes.get('/images')({
    query: { limit: '2' },
  }, firstResponse);

  assert.equal(firstResponse.statusCode, 200);
  assert.deepEqual(firstResponse.body.items, [
    {
      key: 'gallery/a.jpg',
      original: 'https://images.example.com/gallery/a.jpg',
      thumbnail: 'https://images.example.com/gallery/preview/a.jpg',
    },
    {
      key: 'gallery/b.png',
      original: 'https://images.example.com/gallery/b.png',
      thumbnail: 'https://images.example.com/gallery/preview/b.png',
    },
  ]);
  assert.equal(firstResponse.body.truncated, true);
  assert.match(firstResponse.body.nextCursor, /^[A-Za-z0-9_-]+$/);
  assert.equal(firstResponse.body.nextCursor.includes('after-b'), false);
  assert.equal(sentCommands.length, 3);

  sentCommands.length = 0;
  sendImplementation = async (command) => {
    assert.ok(command instanceof ListObjectsV2Command);
    assert.equal(command.input.Delimiter, '/');
    assert.equal(command.input.MaxKeys, 2);
    assert.equal(command.input.ContinuationToken, 'after-b');
    return {
      Contents: [{ Key: 'gallery/c.gif' }],
      IsTruncated: false,
    };
  };

  const secondResponse = createResponse();
  await routes.get('/images')({
    query: {
      limit: '2',
      cursor: firstResponse.body.nextCursor,
    },
  }, secondResponse);

  assert.deepEqual(secondResponse.body, {
    items: [{
      key: 'gallery/c.gif',
      original: 'https://images.example.com/gallery/c.gif',
      thumbnail: 'https://images.example.com/gallery/preview/c.gif',
    }],
    nextCursor: null,
    truncated: false,
  });
  assert.equal(sentCommands.length, 1);
});

test('GET /images rejects invalid pagination limits before requesting R2', async () => {
  const invalidLimits = ['0', '101', '1.5', ' 1', '', ['10'], 10];

  for (const limit of invalidLimits) {
    sentCommands.length = 0;
    const res = createResponse();

    await routes.get('/images')({
      query: { limit },
    }, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'Invalid limit');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(sentCommands.length, 0);
  }
});

test('GET /images rejects malformed or incompatible cursors before requesting R2', async () => {
  const invalidCursors = [
    'not+a-base64url-cursor',
    Buffer.from('not-json').toString('base64url'),
    Buffer.from(JSON.stringify({
      v: 2,
      prefix: 'gallery/',
      token: 'next-page',
    })).toString('base64url'),
    Buffer.from(JSON.stringify({
      v: 1,
      prefix: 'other-gallery/',
      token: 'next-page',
    })).toString('base64url'),
    ['cursor'],
  ];

  for (const cursor of invalidCursors) {
    sentCommands.length = 0;
    const res = createResponse();

    await routes.get('/images')({
      query: {
        limit: '40',
        cursor,
      },
    }, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'Invalid cursor');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(sentCommands.length, 0);
  }
});

test('GET /images pagination encodes every object-key path segment', async () => {
  sentCommands.length = 0;
  sendImplementation = async (command) => {
    assert.ok(command instanceof ListObjectsV2Command);
    assert.equal(command.input.MaxKeys, 100);
    return {
      Contents: [{ Key: 'gallery/夏 日 #1?.jpg' }],
      IsTruncated: false,
    };
  };

  const res = createResponse();
  await routes.get('/images')({
    query: { limit: '100' },
  }, res);

  assert.deepEqual(res.body, {
    items: [{
      key: 'gallery/夏 日 #1?.jpg',
      original: 'https://images.example.com/gallery/%E5%A4%8F%20%E6%97%A5%20%231%3F.jpg',
      thumbnail: 'https://images.example.com/gallery/preview/%E5%A4%8F%20%E6%97%A5%20%231%3F.jpg',
    }],
    nextCursor: null,
    truncated: false,
  });
  assert.equal(sentCommands.length, 1);
});

test('GET /images maps an R2 timeout to a non-cacheable 504 response', async () => {
  sentCommands.length = 0;
  sendImplementation = async () => {
    const error = new Error('request aborted');
    error.name = 'AbortError';
    throw error;
  };

  const res = createResponse();
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await routes.get('/images')({}, res);
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(res.statusCode, 504);
  assert.equal(res.body, 'Error loading images');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(sentCommands.length, 1);
});

test('GET /images rejects a repeated R2 continuation token', async () => {
  sentCommands.length = 0;
  sendImplementation = async () => ({
    Contents: [{ Key: 'gallery/a.jpg' }],
    IsTruncated: true,
    NextContinuationToken: 'repeated-page',
  });

  const res = createResponse();
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await routes.get('/images')({}, res);
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(res.statusCode, 502);
  assert.equal(res.body, 'Error loading images');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(sentCommands.length, 2);
});

test('GET /images caps oversized catalogs and marks the partial response', async () => {
  sentCommands.length = 0;
  sendImplementation = async () => ({
    Contents: Array.from({ length: 5_001 }, (_, index) => ({
      Key: `gallery/photo-${String(index).padStart(4, '0')}.jpg`,
    })),
    IsTruncated: false,
  });

  const res = createResponse();
  await routes.get('/images')({}, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.length, 5_000);
  assert.equal(res.headers.get('x-gallery-truncated'), 'true');
  assert.match(
    res.headers.get('vercel-cdn-cache-control'),
    /max-age=300/
  );
});

test('GET /exif rejects keys outside the configured image directory before R2', async () => {
  sentCommands.length = 0;
  const res = createResponse();

  await routes.get('/exif/:key')({
    params: { key: 'private/secret.jpg' },
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body, 'Invalid image key');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(sentCommands.length, 0);
});

test('GET /exif skips R2 for image formats unsupported by the EXIF parser', async () => {
  sentCommands.length = 0;
  const res = createResponse();

  await routes.get('/exif/:key')({
    params: { key: 'gallery/photo.png' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {});
  assert.equal(sentCommands.length, 0);
});

test('GET /exif reads a 256KB range first and falls back once on parse failure', async () => {
  sentCommands.length = 0;
  let request = 0;
  sendImplementation = async (command) => {
    assert.ok(command instanceof GetObjectCommand);
    request += 1;
    if (request === 1) {
      assert.equal(command.input.Range, 'bytes=0-262143');
      return {
        Body: Readable.from([Buffer.from('partial')]),
        ContentLength: 7,
      };
    }
    assert.equal(command.input.Range, undefined);
    return {
      Body: Readable.from([Buffer.from('full-image')]),
      ContentLength: 10,
    };
  };
  parseImplementation = (buffer) => {
    if (buffer.toString() === 'partial') {
      throw new Error('truncated EXIF');
    }
    return {
      tags: {
        FNumber: 2.8,
        ExposureTime: 0.01,
        ISO: 100,
      },
    };
  };

  const res = createResponse();
  await routes.get('/exif/:key')({
    params: { key: 'gallery/photo.jpg' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    FNumber: 2.8,
    ExposureTime: 0.01,
    ISO: 100,
  });
  assert.equal(sentCommands.length, 2);
  assert.match(
    res.headers.get('vercel-cdn-cache-control'),
    /max-age=3600/
  );
});

test('GET /config is cached and returns the normalized public image base URL', async () => {
  const res = createResponse();

  await routes.get('/config')({}, res);

  assert.deepEqual(res.body, {
    IMAGE_BASE_URL: 'https://images.example.com',
  });
  assert.match(
    res.headers.get('vercel-cdn-cache-control'),
    /max-age=86400/
  );
});

test('GET /images accepts webp and avif assets alongside jpeg and png', async () => {
  sentCommands.length = 0;
  sendImplementation = async () => ({
    Contents: [
      { Key: 'gallery/moment-01.webp' },
      { Key: 'gallery/moment-02.avif' },
      { Key: 'gallery/notes.txt' },
    ],
    IsTruncated: false,
  });

  const res = createResponse();
  await routes.get('/images')({ query: { limit: '10' } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.items.map((item) => item.key), [
    'gallery/moment-01.webp',
    'gallery/moment-02.avif',
  ]);
});

test('GET /exif returns rich camera fields while stripping GPS coordinates', async () => {
  sentCommands.length = 0;
  sendImplementation = async () => ({
    Body: Readable.from([Buffer.from('jpeg-header')]),
    ContentLength: 11,
  });
  parseImplementation = () => ({
    imageSize: { width: 4032, height: 3024 },
    tags: {
      Make: 'Apple',
      Model: 'iPhone 13 Pro Max',
      LensModel: '5.7mm f/1.5',
      FNumber: 1.5,
      ExposureTime: 0.004,
      ISO: 50,
      FocalLength: 5.7,
      FocalLengthIn35mmFormat: 44,
      DateTimeOriginal: 1733591018,
      GPSLatitude: 5.9804,
      GPSLongitude: 116.0735,
    },
  });

  const res = createResponse();
  await routes.get('/exif/:key')({
    params: { key: 'gallery/135ne-sunset.jpg' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.Model, 'iPhone 13 Pro Max');
  assert.equal(res.body.FocalLengthIn35mmFormat, 44);
  assert.equal(res.body.DateTimeOriginal, 1733591018);
  assert.equal(res.body.ImageWidth, 4032);
  assert.equal('GPSLatitude' in res.body, false);
  assert.equal('GPSLongitude' in res.body, false);
});

test('GET /manifest serves cached manifest JSON from R2 and maps missing manifest to 404', async () => {
  sentCommands.length = 0;
  sendImplementation = async (command) => {
    assert.ok(command instanceof GetObjectCommand);
    assert.equal(command.input.Key, 'gallery/gallery-manifest.json');
    return {
      Body: Readable.from([Buffer.from(JSON.stringify({ items: [{ id: 'm1' }] }))]),
      ContentLength: 23,
    };
  };

  const okRes = createResponse();
  await routes.get('/manifest')({}, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.deepEqual(okRes.body, { items: [{ id: 'm1' }] });
  assert.match(okRes.headers.get('vercel-cdn-cache-control'), /stale-while-revalidate=86400/);

  sendImplementation = async () => {
    const err = new Error('not found');
    err.name = 'NoSuchKey';
    throw err;
  };
  const missRes = createResponse();
  await routes.get('/manifest')({}, missRes);
  assert.equal(missRes.statusCode, 404);
});

test('listManifestPage paginates with opaque cursors and hydrates media optimizer URLs', () => {
  const manifestItems = [
    {
      id: 'm1',
      key: 'gallery/135ne 2024-12-08.jpg',
      original: 'https://old-r2.dev/gallery/135ne%202024-12-08.jpg',
      thumbnail: 'https://old-r2.dev/gallery/preview/135ne%202024-12-08.jpg',
      hasPreview: true,
      film: '135 NE',
    },
    {
      id: 'm2',
      key: 'gallery/loop.gif',
      original: 'https://old-r2.dev/gallery/loop.gif',
      thumbnail: 'https://old-r2.dev/gallery/loop.gif',
      hasPreview: false,
      film: '随手存',
    },
    {
      id: 'm3',
      key: 'gallery/fxn.jpg',
      original: 'https://old-r2.dev/gallery/fxn.jpg',
      thumbnail: 'https://old-r2.dev/gallery/preview/fxn.jpg',
      hasPreview: true,
      film: 'FXN R',
    },
  ];

  const first = server._test.listManifestPage(manifestItems, 2, undefined);
  assert.equal(first.items.length, 2);
  assert.equal(first.truncated, true);
  assert.ok(first.nextCursor);
  assert.equal(
    first.items[0].original,
    'https://images.example.com/gallery/135ne%202024-12-08.jpg'
  );
  assert.equal(
    first.items[0].thumbnail,
    '/media?key=gallery%2F135ne%202024-12-08.jpg&w=960&f=webp'
  );
  assert.equal(
    first.items[0].display,
    '/media?key=gallery%2F135ne%202024-12-08.jpg&w=2048&f=webp'
  );
  // Animated GIFs stay untouched on direct original URL.
  assert.equal(
    first.items[1].thumbnail,
    'https://images.example.com/gallery/loop.gif'
  );
  assert.equal(first.items[1].display, undefined);

  const token = server._test.decodeImageCursor(first.nextCursor);
  const second = server._test.listManifestPage(manifestItems, 2, token);
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].id, 'm3');
  assert.equal(second.nextCursor, null);
  assert.equal(second.truncated, false);

  assert.throws(
    () => server._test.listManifestPage(manifestItems, 2, 'not-a-manifest-token'),
    /Invalid cursor/
  );
});

test('GET /media rejects invalid keys, widths, and formats before touching R2', async () => {
  sentCommands.length = 0;

  for (const query of [
    { key: 'other/photo.jpg', w: '960' },
    { key: 'gallery/preview/photo.jpg', w: '960' },
    { key: 'gallery/../secret.jpg', w: '960' },
    { key: 'gallery/anim.gif', w: '960' },
    { key: 'gallery/photo.jpg', w: '999' },
    { key: 'gallery/photo.jpg', w: '960', f: 'png' },
  ]) {
    const res = createResponse();
    await routes.get('/media')({ query }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }

  assert.equal(sentCommands.length, 0);
});

test('GET /media resizes R2 originals via sharp with immutable edge cache headers', async () => {
  sentCommands.length = 0;
  sharpCalls = [];
  sharpOutputImplementation = async () => Buffer.from('optimized-webp-data');
  sendImplementation = async (command) => {
    assert.ok(command instanceof GetObjectCommand);
    assert.equal(command.input.Key, 'gallery/IMG_0955.JPG');
    return {
      Body: Readable.from([Buffer.from('raw-camera-jpeg')]),
      ContentLength: 15,
    };
  };

  const res = createResponse();
  await routes.get('/media')({
    query: { key: 'gallery/IMG_0955.JPG', w: '2048', f: 'webp' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  assert.match(res.headers.get('cache-control'), /max-age=31536000, immutable/);
  assert.match(
    res.headers.get('vercel-cdn-cache-control'),
    /max-age=31536000, immutable/
  );
  assert.deepEqual(res.body, Buffer.from('optimized-webp-data'));
  assert.equal(sharpCalls.length, 1);
  assert.equal(sharpCalls[0].ops[0].op, 'rotate');
  assert.equal(sharpCalls[0].ops[1].op, 'resize');
  assert.equal(sharpCalls[0].ops[1].width, 2048);
  assert.equal(sharpCalls[0].ops[1].withoutEnlargement, true);
  assert.equal(sharpCalls[0].ops[2].op, 'webp');
});

test('GET /media maps missing R2 originals to non-cacheable 404 responses', async () => {
  sentCommands.length = 0;
  sendImplementation = async () => {
    const err = new Error('missing');
    err.name = 'NoSuchKey';
    throw err;
  };

  const res = createResponse();
  await routes.get('/media')({
    query: { key: 'gallery/missing.jpg', w: '960' },
  }, res);

  assert.equal(res.statusCode, 404);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});
