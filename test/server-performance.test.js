const assert = require('node:assert/strict');
const Module = require('node:module');
const { Readable } = require('node:stream');
const test = require('node:test');

const routes = new Map();
const sentCommands = [];
let sendImplementation = async () => ({});
let parseImplementation = () => ({ tags: {} });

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
