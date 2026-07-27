import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const publicRoot = join(projectRoot, 'public');
const port = Number.parseInt(process.env.FIXTURE_PORT || '4173', 10);
const vercelConfig = JSON.parse(
  readFileSync(join(projectRoot, 'vercel.json'), 'utf8')
);
const documentSecurityHeaders = vercelConfig.routes.find(
  (route) => route.continue === true && route.headers
)?.headers || {};

const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(value));
}

function getScenario(request) {
  try {
    const referer = new URL(request.headers.referer || `http://127.0.0.1:${port}/`);
    return referer.searchParams.get('scenario') || 'normal';
  } catch {
    return 'normal';
  }
}

function imageRecord(index) {
  const width = [720, 900, 800, 640, 960][index % 5];
  const height = [960, 600, 800, 880, 640][index % 5];
  return {
    key: `gallery/photo-${String(index + 1).padStart(2, '0')}.jpg`,
    original: `http://127.0.0.1:${port}/fixture/original/${index + 1}.svg`,
    thumbnail: `http://127.0.0.1:${port}/fixture/thumb/${index + 1}.svg`,
    width,
    height,
  };
}

function svgFor(index, original) {
  const record = imageRecord(index - 1);
  const width = original ? record.width : Math.round(record.width / 3);
  const height = original ? record.height : Math.round(record.height / 3);
  const hue = (index * 37) % 360;
  const nextHue = (hue + 38) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop stop-color="hsl(${hue} 42% 36%)"/>
        <stop offset="1" stop-color="hsl(${nextHue} 54% 70%)"/>
      </linearGradient>
    </defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="${Math.round(width * 0.68)}" cy="${Math.round(height * 0.3)}" r="${Math.round(Math.min(width, height) * 0.13)}" fill="rgba(255,255,255,.36)"/>
    <path d="M0 ${Math.round(height * 0.82)} L${Math.round(width * 0.42)} ${Math.round(height * 0.48)} L${Math.round(width * 0.7)} ${Math.round(height * 0.72)} L${width} ${Math.round(height * 0.44)} V${height} H0Z" fill="rgba(4,33,30,.44)"/>
    <text x="${Math.round(width * 0.07)}" y="${Math.round(height * 0.12)}" fill="rgba(255,255,255,.88)" font-family="system-ui" font-size="${Math.max(16, Math.round(width * 0.06))}" font-weight="600">${String(index).padStart(2, '0')}</text>
  </svg>`;
}

async function serveStatic(pathname, response) {
  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const safePath = normalize(relativePath);
  if (safePath.startsWith('..')) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }

  const absolutePath = join(publicRoot, safePath);
  try {
    const details = await stat(absolutePath);
    if (!details.isFile()) throw new Error('Not a file');
    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': contentTypes[extname(absolutePath)] || 'application/octet-stream',
      ...(extname(absolutePath) === '.html' ? documentSecurityHeaders : {}),
    });
    createReadStream(absolutePath).pipe(response);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || '/', `http://127.0.0.1:${port}`);
  const scenario = getScenario(request);

  if (url.pathname === '/config') {
    sendJson(response, scenario === 'config-error' ? 500 : 200, {
      IMAGE_BASE_URL: `http://127.0.0.1:${port}/fixture/original`,
    });
    return;
  }

  if (url.pathname === '/images') {
    if (scenario === 'images-error') {
      sendJson(response, 500, { error: 'Fixture image list failure' });
      return;
    }

    if (scenario === 'empty') {
      sendJson(response, 200, url.searchParams.has('limit')
        ? { items: [], nextCursor: null, truncated: false }
        : []);
      return;
    }

    const records = Array.from({ length: 38 }, (_, index) => imageRecord(index));
    if (scenario === 'broken-image') {
      records[2] = {
        ...records[2],
        thumbnail: `http://127.0.0.1:${port}/fixture/missing/3.svg`,
      };
    }
    if (url.searchParams.has('limit')) {
      const requestedLimit = Number.parseInt(url.searchParams.get('limit'), 10);
      const cursor = url.searchParams.get('cursor');
      const offset = cursor
        ? Number.parseInt(cursor.replace(/^fixture-/, ''), 10)
        : 0;
      if (
        !Number.isFinite(requestedLimit)
        || requestedLimit < 1
        || !Number.isFinite(offset)
        || offset < 0
      ) {
        sendJson(response, 400, { error: 'Invalid fixture pagination' });
        return;
      }

      const pageSize = Math.min(requestedLimit, 20);
      const pageItems = records.slice(offset, offset + pageSize);
      const nextOffset = offset + pageItems.length;
      const nextCursor = nextOffset < records.length
        ? `fixture-${nextOffset}`
        : null;
      sendJson(response, 200, {
        items: pageItems,
        nextCursor,
        truncated: Boolean(nextCursor),
      });
      return;
    }

    sendJson(response, 200, records);
    return;
  }

  if (url.pathname.startsWith('/fixture/thumb/') || url.pathname.startsWith('/fixture/original/')) {
    const index = Number.parseInt(url.pathname.split('/').at(-1), 10);
    if (!Number.isFinite(index) || index < 1) {
      response.writeHead(404);
      response.end();
      return;
    }
    const original = url.pathname.includes('/original/');
    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': 'image/svg+xml; charset=utf-8',
    });
    response.end(svgFor(index, original));
    return;
  }

  if (url.pathname.startsWith('/exif/')) {
    sendJson(response, 200, {
      ExposureTime: 0.004,
      FNumber: 2.8,
      ISO: 160,
    });
    return;
  }

  await serveStatic(url.pathname, response);
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`Fixture gallery running at http://127.0.0.1:${port}\n`);
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
