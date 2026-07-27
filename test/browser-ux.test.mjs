import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const galleryReadyTimeout = 10_000;

let browser;
let fixtureProcess;
let fixtureOutput = '';
let baseUrl;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function reservePort() {
  const server = createServer();
  server.unref();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });

  if (!port) {
    throw new Error('Unable to reserve an independent fixture port');
  }
  return port;
}

async function waitForFixture() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (fixtureProcess.exitCode !== null) {
      throw new Error(
        `Fixture server exited with code ${fixtureProcess.exitCode}\n${fixtureOutput}`
      );
    }

    try {
      const response = await fetch(baseUrl);
      if (response.ok) return;
    } catch {
      // The child process may still be binding its socket.
    }
    await delay(50);
  }

  throw new Error(`Fixture server did not become ready\n${fixtureOutput}`);
}

async function stopFixture() {
  if (!fixtureProcess || fixtureProcess.exitCode !== null) return;

  fixtureProcess.kill('SIGTERM');
  const exited = once(fixtureProcess, 'exit');
  const forced = delay(2_000).then(() => {
    if (fixtureProcess.exitCode === null) fixtureProcess.kill('SIGKILL');
  });
  await Promise.race([exited, forced]);
}

async function createPage(viewport) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(galleryReadyTimeout);
  page.setDefaultNavigationTimeout(galleryReadyTimeout);
  return { context, page };
}

async function waitForGalleryReady(page) {
  await page.waitForFunction(
    () => {
      const gallery = document.querySelector('#gallery');
      return (
        document.body.dataset.galleryState
        && document.body.dataset.galleryState !== 'loading'
        && gallery?.getAttribute('aria-busy') === 'false'
        && document.querySelector('.gallery-item:not(:disabled)')
      );
    },
    undefined,
    { timeout: galleryReadyTimeout }
  );
}

async function settleLayout(page) {
  await page.evaluate(
    () => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    })
  );
}

async function waitForGalleryStable(page) {
  const deadline = Date.now() + galleryReadyTimeout;
  let previousCount = -1;

  while (Date.now() < deadline) {
    await waitForGalleryReady(page);
    const currentCount = await page.locator('.gallery-item').count();
    await page.waitForTimeout(250);
    const nextCount = await page.locator('.gallery-item').count();
    const busy = await page.locator('#gallery').getAttribute('aria-busy');
    if (
      busy === 'false'
      && currentCount === nextCount
      && currentCount === previousCount
    ) {
      return;
    }
    previousCount = nextCount;
  }

  throw new Error('Gallery did not reach a stable item count');
}

function photoToken(href) {
  const url = new URL(href);
  const queryValue = url.searchParams.get('photo');
  if (queryValue !== null) return queryValue;

  const hash = url.hash.replace(/^#/, '');
  const hashValue = new URLSearchParams(hash).get('photo');
  if (hashValue !== null) return hashValue;

  const pathMatch = url.pathname.match(/\/photo\/([^/]+)\/?$/);
  return pathMatch ? decodeURIComponent(pathMatch[1]) : null;
}

async function firstVisiblePhoto(page) {
  return page.evaluate(() => {
    const headerBottom = Math.max(
      0,
      document.querySelector('.site-header')?.getBoundingClientRect().bottom || 0
    );
    const candidates = [...document.querySelectorAll('.gallery-item')]
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          label: element.getAttribute('aria-label'),
          left: rect.left,
          offset: rect.top - headerBottom,
          top: rect.top,
          visible: rect.bottom > headerBottom + 1 && rect.top < innerHeight,
        };
      })
      .filter((item) => item.visible)
      .sort((first, second) => first.top - second.top || first.left - second.left);

    return candidates[0] || null;
  });
}

before(async () => {
  const port = await reservePort();
  baseUrl = `http://127.0.0.1:${port}/`;
  fixtureProcess = spawn(process.execPath, ['test/fixture-server.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      FIXTURE_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  fixtureProcess.stdout.on('data', (chunk) => {
    fixtureOutput += chunk;
  });
  fixtureProcess.stderr.on('data', (chunk) => {
    fixtureOutput += chunk;
  });

  await waitForFixture();
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHANNEL
      ? { channel: process.env.PLAYWRIGHT_CHANNEL }
      : {}),
  });
});

after(async () => {
  await browser?.close();
  await stopFixture();
});

test('320, 375, 768, and 1280 pixel viewports have no horizontal overflow', async (t) => {
  for (const width of [320, 375, 768, 1280]) {
    await t.test(`${width}px`, async () => {
      const { context, page } = await createPage({ width, height: 900 });
      try {
        await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await waitForGalleryReady(page);

        const metrics = await page.evaluate(() => ({
          bodyScrollWidth: document.body.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          htmlScrollWidth: document.documentElement.scrollWidth,
          innerWidth,
        }));
        const widestContent = Math.max(
          metrics.bodyScrollWidth,
          metrics.htmlScrollWidth
        );

        assert.ok(
          widestContent <= metrics.clientWidth + 1,
          `${width}px viewport overflowed: ${JSON.stringify(metrics)}`
        );
      } finally {
        await context.close();
      }
    });
  }
});

test('768px gallery items remain in source order in the DOM', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForGalleryReady(page);

    const labels = await page.locator('.gallery-item').evaluateAll((items) => (
      items.map((item) => item.getAttribute('aria-label'))
    ));
    const expected = labels.map((_, index) => `查看照片 ${index + 1}`);

    assert.ok(labels.length > 0, 'Expected at least one gallery item');
    assert.deepEqual(labels, expected);
  } finally {
    await context.close();
  }
});

test('an older array-shaped /images response remains compatible', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  await page.route('**/images?*', async (route) => {
    const upstream = await route.fetch();
    const payload = await upstream.json();
    await route.fulfill({ response: upstream, json: payload.items });
  });

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForGalleryReady(page);

    assert.notEqual(await page.locator('body').getAttribute('data-gallery-state'), 'fatal');
    assert.ok(await page.locator('.gallery-item').count() > 0);
    await page.locator('.gallery-item').first().click();
    assert.equal(await page.locator('#modal-counter').textContent(), '01 / 20');
  } finally {
    await context.close();
  }
});

test('bounded empty catalog pages remain resumable instead of becoming empty', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  let catalogRequestCount = 0;
  await page.route('**/images?*', async (route) => {
    catalogRequestCount += 1;
    if (catalogRequestCount <= 6) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [],
          nextCursor: `empty-page-${catalogRequestCount}`,
          truncated: true,
        }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items: [{
          key: 'gallery/photo-01.jpg',
          original: `${baseUrl}fixture/original/1.svg`,
          thumbnail: `${baseUrl}fixture/thumb/1.svg`,
          width: 720,
          height: 960,
        }],
        nextCursor: null,
        truncated: false,
      }),
    });
  });

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => (
        document.body.dataset.galleryState === 'partial'
        && !document.querySelector('#load-more')?.hidden
      )
    );
    assert.equal(catalogRequestCount, 6);
    assert.equal(await page.locator('#load-more').textContent(), '继续读取目录');

    await page.locator('#load-more').click();
    await waitForGalleryReady(page);
    assert.equal(catalogRequestCount, 7);
    assert.equal(await page.locator('.gallery-item').count(), 1);
  } finally {
    await context.close();
  }
});

test('weak-network first-photo position stays stable when the image loads', async () => {
  const { context, page } = await createPage({ width: 375, height: 900 });
  let releaseImages;
  const imageGate = new Promise((resolve) => {
    releaseImages = resolve;
  });

  await page.addInitScript(() => {
    window.__galleryLayoutShift = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) {
          window.__galleryLayoutShift += entry.value;
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.route('**/images*', async (route) => {
    const upstream = await route.fetch();
    const payload = await upstream.json();
    const records = Array.isArray(payload) ? payload : payload.items;
    const withoutDimensions = records.map(({ width, height, ...record }) => record);
    await route.fulfill({
      response: upstream,
      json: Array.isArray(payload)
        ? withoutDimensions
        : { ...payload, items: withoutDimensions },
    });
  });
  await page.route('**/fixture/thumb/**', async (route) => {
    await imageGate;
    await route.continue();
  });

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const firstItem = page.locator('.gallery-item').first();
    await firstItem.waitFor({ state: 'attached' });
    await settleLayout(page);
    const topBeforeLoad = await firstItem.evaluate(
      (element) => element.getBoundingClientRect().top
    );

    releaseImages();
    releaseImages = null;
    await page.waitForFunction(
      () => {
        const firstImage = document
          .querySelector('.gallery-item')
          ?.querySelector('img');
        return firstImage?.classList.contains('loaded')
          && document.querySelector('#loading')?.hidden;
      },
      undefined,
      { timeout: galleryReadyTimeout }
    );
    await settleLayout(page);
    const topAfterLoad = await firstItem.evaluate(
      (element) => element.getBoundingClientRect().top
    );
    const cumulativeLayoutShift = await page.evaluate(
      () => window.__galleryLayoutShift
    );

    assert.ok(
      Math.abs(topAfterLoad - topBeforeLoad) <= 2,
      `First photo shifted from ${topBeforeLoad}px to ${topAfterLoad}px`
    );
    assert.ok(
      cumulativeLayoutShift <= 0.05,
      `Weak-network cumulative layout shift was ${cumulativeLayoutShift}`
    );
  } finally {
    releaseImages?.();
    await context.close();
  }
});

test('Save-Data limits the initial batch and disables automatic append', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setDataSaverOverride', {
      dataSaverEnabled: true,
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForGalleryReady(page);
    assert.equal(
      await page.evaluate(() => navigator.connection?.saveData),
      true,
      'Chromium did not expose the requested Save-Data preference'
    );

    const initialCount = await page.locator('.gallery-item').count();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(750);
    const countAfterScroll = await page.locator('.gallery-item').count();

    assert.deepEqual(
      {
        didNotAutoAppend: countAfterScroll === initialCount,
        initialBatchAtMostFour: initialCount > 0 && initialCount <= 4,
      },
      {
        didNotAutoAppend: true,
        initialBatchAtMostFour: true,
      },
      `Save-Data counts were ${initialCount} initially and ${countAfterScroll} after scrolling`
    );
  } finally {
    await context.close();
  }
});

test('empty and fatal catalog states remain explicit and actionable', async (t) => {
  await t.test('empty catalog', async () => {
    const { context, page } = await createPage({ width: 375, height: 900 });
    try {
      await page.goto(`${baseUrl}?scenario=empty`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForFunction(
        () => document.body.dataset.galleryState === 'empty'
      );

      assert.equal(
        await page.locator('#gallery-message').textContent(),
        '暂时没有可展示的照片。'
      );
      assert.equal(await page.locator('.gallery-item').count(), 0);
      assert.equal(await page.locator('#load-more').isHidden(), true);
    } finally {
      await context.close();
    }
  });

  await t.test('catalog failure', async () => {
    const { context, page } = await createPage({ width: 375, height: 900 });
    try {
      await page.goto(`${baseUrl}?scenario=images-error`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForFunction(
        () => document.body.dataset.galleryState === 'fatal'
      );

      assert.equal(
        await page.locator('#gallery-message').getAttribute('role'),
        'alert'
      );
      assert.equal(await page.locator('#retry-load').isVisible(), true);
      assert.equal(await page.locator('#retry-load').isEnabled(), true);
    } finally {
      await context.close();
    }
  });
});

test('photo URL history supports next, back, close, and focus restoration', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForGalleryReady(page);
    const firstItem = page.locator('.gallery-item').first();
    await firstItem.focus();

    await Promise.all([
      page.waitForURL((url) => photoToken(url.href) !== null),
      firstItem.click(),
    ]);
    const firstPhotoUrl = page.url();
    const firstPhoto = photoToken(firstPhotoUrl);
    assert.ok(firstPhoto, `Expected a photo URL after opening, got ${firstPhotoUrl}`);
    assert.equal(await page.locator('dialog').evaluate((dialog) => dialog.open), true);
    assert.equal(
      await page.locator('.close').evaluate(
        (button) => document.activeElement === button
      ),
      true,
      'Opening the viewer should focus the close button'
    );

    await page.keyboard.press('Shift+Tab');
    assert.equal(
      await page.locator('.modal-details summary').evaluate(
        (summary) => document.activeElement === summary
      ),
      true,
      'Shift+Tab should wrap to the final viewer control'
    );
    await page.keyboard.press('Tab');
    assert.equal(
      await page.locator('.close').evaluate(
        (button) => document.activeElement === button
      ),
      true,
      'Tab should wrap back to the first viewer control'
    );

    await page.keyboard.press('ArrowRight');
    await page.waitForURL((url) => {
      const nextPhoto = photoToken(url.href);
      return nextPhoto !== null && nextPhoto !== firstPhoto;
    });
    await page.waitForFunction(
      () => /照片\s*2/.test(document.querySelector('#img01')?.alt || '')
    );
    assert.match(
      await page.locator('#img01').getAttribute('alt'),
      /照片\s*2/,
      'ArrowRight should show photo 2'
    );

    await Promise.all([
      page.waitForURL(firstPhotoUrl),
      page.evaluate(() => history.back()),
    ]);
    await page.waitForFunction(
      () => /照片\s*1/.test(document.querySelector('#img01')?.alt || '')
    );
    assert.equal(await page.locator('dialog').evaluate((dialog) => dialog.open), true);
    assert.match(await page.locator('#img01').getAttribute('alt'), /照片\s*1/);

    await Promise.all([
      page.waitForURL((url) => photoToken(url.href) === null),
      page.evaluate(() => history.back()),
    ]);
    await page.waitForFunction(
      () => (
        !document.querySelector('dialog')?.open
        && document.activeElement === document.querySelector('.gallery-item')
      )
    );
    assert.equal(await page.locator('dialog').evaluate((dialog) => dialog.open), false);
    assert.equal(
      await firstItem.evaluate((element) => document.activeElement === element),
      true,
      'Closing through history should restore focus to the originating photo'
    );
  } finally {
    await context.close();
  }
});

test('closing after navigating from a direct photo link exits the viewer', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  try {
    const directLink = new URL(baseUrl);
    directLink.searchParams.set('photo', 'gallery/photo-01.jpg');
    await page.goto(directLink.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => (
        document.querySelector('dialog')?.open
        && /照片\s*1/.test(document.querySelector('#img01')?.alt || '')
      )
    );

    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () => /照片\s*2/.test(document.querySelector('#img01')?.alt || '')
    );
    await page.locator('.close').click();
    await page.waitForFunction(
      () => (
        !new URL(location.href).searchParams.has('photo')
        && !document.querySelector('dialog')?.open
      )
    );

    assert.equal(photoToken(page.url()), null);
  } finally {
    await context.close();
  }
});

test('reduced-motion preference disables viewer entry animation', async () => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 900 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(galleryReadyTimeout);

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForGalleryReady(page);
    await page.locator('.gallery-item').first().click();

    assert.equal(
      await page.locator('#img01').evaluate(
        (image) => getComputedStyle(image).animationName
      ),
      'none'
    );
  } finally {
    await context.close();
  }
});

test('a deep link can resolve a photo from a later catalog page', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  const catalogRequests = [];
  let releaseThumbnails;
  const thumbnailGate = new Promise((resolve) => {
    releaseThumbnails = resolve;
  });
  await page.route('**/fixture/thumb/**', async (route) => {
    await thumbnailGate;
    await route.continue();
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/images') {
      catalogRequests.push(url.searchParams.get('cursor'));
    }
  });

  try {
    const deepLink = new URL(baseUrl);
    deepLink.searchParams.set('photo', 'gallery/photo-35.jpg');
    await page.goto(deepLink.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => (
        document.querySelector('dialog')?.open
        && /照片\s*35/.test(document.querySelector('#img01')?.alt || '')
      ),
      undefined,
      { timeout: galleryReadyTimeout }
    );

    assert.deepEqual(
      catalogRequests,
      [null, 'fixture-20'],
      `Unexpected catalog request chain: ${JSON.stringify(catalogRequests)}`
    );
    assert.equal(
      await page.locator('#modal-counter').textContent(),
      '35 / 38'
    );
  } finally {
    releaseThumbnails();
    await context.close();
  }
});

test('viewer navigation can cross a catalog-page boundary', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  const catalogRequests = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/images') {
      catalogRequests.push(url.searchParams.get('cursor'));
    }
  });

  try {
    const boundaryLink = new URL(baseUrl);
    boundaryLink.searchParams.set('photo', 'gallery/photo-20.jpg');
    await page.goto(boundaryLink.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => (
        document.querySelector('dialog')?.open
        && /照片\s*20/.test(document.querySelector('#img01')?.alt || '')
      )
    );
    assert.equal(await page.locator('#modal-counter').textContent(), '20 / 20+');
    assert.equal(await page.locator('#modal-next').isEnabled(), true);

    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () => /照片\s*21/.test(document.querySelector('#img01')?.alt || '')
    );

    assert.deepEqual(catalogRequests, [null, 'fixture-20']);
    assert.equal(await page.locator('#modal-counter').textContent(), '21 / 38');
  } finally {
    await context.close();
  }
});

test('browser Back cancels a pending cross-page viewer advance', async () => {
  const { context, page } = await createPage({ width: 1280, height: 900 });
  let releaseCatalogPage;
  let markCatalogRequestStarted;
  const catalogGate = new Promise((resolve) => {
    releaseCatalogPage = resolve;
  });
  const catalogRequestStarted = new Promise((resolve) => {
    markCatalogRequestStarted = resolve;
  });
  await page.route('**/images?*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has('cursor')) {
      markCatalogRequestStarted();
      await catalogGate;
    }
    await route.continue();
  });

  try {
    const directLink = new URL(baseUrl);
    directLink.searchParams.set('photo', 'gallery/photo-19.jpg');
    await page.goto(directLink.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => (
        document.querySelector('dialog')?.open
        && /照片\s*19/.test(document.querySelector('#img01')?.alt || '')
      )
    );
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () => /照片\s*20/.test(document.querySelector('#img01')?.alt || '')
    );

    await page.keyboard.press('ArrowRight');
    await catalogRequestStarted;
    await page.evaluate(() => history.back());
    await page.waitForFunction(
      () => /照片\s*19/.test(document.querySelector('#img01')?.alt || '')
    );

    releaseCatalogPage();
    releaseCatalogPage = null;
    await page.waitForFunction(
      () => document.querySelector('#modal-counter')?.textContent === '19 / 38'
    );
    assert.match(await page.locator('#img01').getAttribute('alt'), /照片\s*19/);
    assert.equal(photoToken(page.url()), 'gallery/photo-19.jpg');
  } finally {
    releaseCatalogPage?.();
    await context.close();
  }
});

test('viewer keeps its catalog cursor and retries a failed boundary request', async () => {
  const { context, page } = await createPage({ width: 768, height: 900 });
  let failedOnce = false;
  await page.route('**/images?*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has('cursor') && !failedOnce) {
      failedOnce = true;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Temporary fixture failure' }),
      });
      return;
    }
    await route.continue();
  });

  try {
    const boundaryLink = new URL(baseUrl);
    boundaryLink.searchParams.set('photo', 'gallery/photo-20.jpg');
    await page.goto(boundaryLink.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => /照片\s*20/.test(document.querySelector('#img01')?.alt || '')
    );

    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () => document.querySelector('#modal-load-status')?.textContent.includes(
        '下一页暂时无法读取'
      )
    );
    assert.match(await page.locator('#img01').getAttribute('alt'), /照片\s*20/);
    assert.equal(await page.locator('#modal-next').isEnabled(), true);

    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () => /照片\s*21/.test(document.querySelector('#img01')?.alt || '')
    );
    assert.equal(failedOnce, true);
    assert.equal(await page.locator('#modal-counter').textContent(), '21 / 38');
  } finally {
    await context.close();
  }
});

test('a horizontal touch swipe advances the continuous viewer', async () => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 900 },
    hasTouch: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(galleryReadyTimeout);
  page.setDefaultNavigationTimeout(galleryReadyTimeout);

  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForGalleryReady(page);
    await page.locator('.gallery-item').first().click();
    const firstPhoto = photoToken(page.url());
    const stage = page.locator('.modal-stage');
    await stage.dispatchEvent('pointerdown', {
      bubbles: true,
      clientX: 310,
      clientY: 420,
      isPrimary: true,
      pointerId: 7,
      pointerType: 'touch',
    });
    await stage.dispatchEvent('pointerup', {
      bubbles: true,
      clientX: 110,
      clientY: 425,
      isPrimary: true,
      pointerId: 7,
      pointerType: 'touch',
    });
    await page.waitForURL((url) => {
      const nextPhoto = photoToken(url.href);
      return nextPhoto !== null && nextPhoto !== firstPhoto;
    });

    assert.match(await page.locator('#img01').getAttribute('alt'), /照片\s*2/);
  } finally {
    await context.close();
  }
});

test('viewport rotation preserves the first visible photo anchor', async () => {
  const { context, page } = await createPage({ width: 375, height: 900 });
  try {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await waitForGalleryReady(page);
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = 'auto';
      document
        .querySelector('[aria-label="查看照片 7"]')
        ?.scrollIntoView({ block: 'start' });
    });
    await settleLayout(page);
    await waitForGalleryStable(page);
    const beforeRotation = await firstVisiblePhoto(page);
    assert.ok(beforeRotation?.label, 'Expected a visible photo before rotation');

    await page.setViewportSize({ width: 667, height: 375 });
    await settleLayout(page);
    await waitForGalleryStable(page);
    const afterRotation = await firstVisiblePhoto(page);

    assert.equal(
      afterRotation?.label,
      beforeRotation.label,
      `Visible anchor changed from ${beforeRotation.label} to ${afterRotation?.label}`
    );
  } finally {
    await context.close();
  }
});
