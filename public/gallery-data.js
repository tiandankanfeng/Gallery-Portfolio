export const REQUEST_TIMEOUT_MS = 15_000;
export const IMAGE_TIMEOUT_MS = 30_000;
export const ORIGINAL_IMAGE_TIMEOUT_MS = 45_000;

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

function createAbortError(message = 'Request aborted') {
    return new DOMException(message, 'AbortError');
}

function createTimeoutError(message) {
    const error = new Error(message);
    error.name = 'TimeoutError';
    return error;
}

function createAbortScope(parentSignal, timeoutMs) {
    const controller = new AbortController();
    let timedOut = false;

    const handleParentAbort = () => {
        controller.abort(parentSignal?.reason || createAbortError());
    };

    if (parentSignal?.aborted) {
        handleParentAbort();
    } else {
        parentSignal?.addEventListener('abort', handleParentAbort, { once: true });
    }

    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? window.setTimeout(() => {
            timedOut = true;
            controller.abort(createTimeoutError('Request timed out'));
        }, timeoutMs)
        : 0;

    return {
        signal: controller.signal,
        timedOut: () => timedOut,
        cleanup() {
            if (timer) {
                window.clearTimeout(timer);
            }
            parentSignal?.removeEventListener('abort', handleParentAbort);
        },
    };
}

export function getConnectionProfile(connection = navigator.connection) {
    const effectiveType = String(connection?.effectiveType || '').toLowerCase();
    const saveData = connection?.saveData === true;
    const verySlow = effectiveType === 'slow-2g' || effectiveType === '2g';
    const constrained = saveData || verySlow;
    const moderate = effectiveType === '3g';

    if (constrained) {
        return {
            autoLoad: false,
            batchCap: 4,
            concurrency: 2,
            rootMargin: 0,
            saveData,
            slow: true,
        };
    }

    if (moderate) {
        return {
            autoLoad: true,
            batchCap: 8,
            concurrency: 3,
            rootMargin: 200,
            saveData,
            slow: true,
        };
    }

    return {
        autoLoad: true,
        batchCap: Number.POSITIVE_INFINITY,
        concurrency: 5,
        rootMargin: 600,
        saveData,
        slow: false,
    };
}

function extractFilename(item) {
    const source = typeof item?.key === 'string' && item.key
        ? item.key
        : (typeof item?.original === 'string' ? item.original : '');
    if (!source) return '';
    try {
        const clean = source.split('?')[0].split('#')[0];
        return decodeURIComponent(clean.split('/').pop() || '');
    } catch {
        return source.split('/').pop() || '';
    }
}

export function isClutterFilename(filename) {
    if (!filename) return false;
    return /_\.pic\./i.test(filename)
        || /^AILab Tools/i.test(filename)
        || /^Photo (Editor|from AILab)/i.test(filename)
        || /^Image from AILab/i.test(filename)
        || /^AgACAg[A-Za-z0-9_-]{12,}/i.test(filename);
}

export function detectFilmFromFilename(filename) {
    if (!filename) return '';
    for (const [pattern, label] of FILM_PREFIX_MAP) {
        if (pattern.test(filename)) {
            return label;
        }
    }
    if (/^(IMG|DSC|DSCF|R00|PXL)_/i.test(filename)) {
        return '相机原片';
    }
    if (isClutterFilename(filename)) {
        return '随手存';
    }
    return '';
}

export function detectDateFromFilename(filename) {
    if (!filename) return '';
    const match = filename.match(
        /(20\d{2})[-_](\d{2})[-_](\d{2})[ T_-](\d{2})(\d{2})(\d{2})?/
    );
    if (match) {
        return `${match[1]}.${match[2]}.${match[3]} ${match[4]}:${match[5]}`;
    }
    const dateOnly = filename.match(/(20\d{2})[-_](\d{2})[-_](\d{2})/);
    if (dateOnly) {
        return `${dateOnly[1]}.${dateOnly[2]}.${dateOnly[3]}`;
    }
    return '';
}

export function formatShutterSpeed(exposure) {
    const value = Number(exposure);
    if (!Number.isFinite(value) || value <= 0) {
        return '';
    }
    return value < 1
        ? `1/${Math.round(1 / value)}s`
        : `${Number(value.toFixed(1))}s`;
}

export function formatExifTimestamp(value) {
    if (typeof value === 'string' && value.trim()) {
        const normalized = value.trim().replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
        const parsed = new Date(normalized);
        if (!Number.isNaN(parsed.getTime())) {
            return formatDateObject(parsed);
        }
        return value.trim();
    }
    if (Number.isFinite(value) && value > 0) {
        // exif-parser returns EXIF timestamps in seconds using UTC fields for local wall time.
        const date = new Date(value * 1000);
        if (!Number.isNaN(date.getTime())) {
            const y = date.getUTCFullYear();
            const m = String(date.getUTCMonth() + 1).padStart(2, '0');
            const d = String(date.getUTCDate()).padStart(2, '0');
            const hh = String(date.getUTCHours()).padStart(2, '0');
            const mm = String(date.getUTCMinutes()).padStart(2, '0');
            return `${y}.${m}.${d} ${hh}:${mm}`;
        }
    }
    return '';
}

function formatDateObject(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${y}.${m}.${d} ${hh}:${mm}`;
}

export function getGalleryItemId(item, index) {
    const candidate = item.slug || item.id || item.key;
    return typeof candidate === 'string' && candidate.length > 0
        ? candidate
        : String(index + 1);
}

export function getGalleryItemLabel(item, index) {
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    return title || `照片 ${index + 1}`;
}

export function normalizeGalleryItem(item, index) {
    if (
        !item
        || typeof item.original !== 'string'
        || item.original.length === 0
        || typeof item.thumbnail !== 'string'
        || item.thumbnail.length === 0
    ) {
        return null;
    }

    const width = Number(item.width);
    const height = Number(item.height);
    const variants = Array.isArray(item.variants)
        ? item.variants
            .filter((variant) => (
                variant
                && typeof variant.url === 'string'
                && Number(variant.width) > 0
            ))
            .map((variant) => ({
                url: variant.url,
                width: Number(variant.width),
            }))
            .sort((a, b) => a.width - b.width)
        : [];

    const filename = extractFilename(item);
    const inferredFilm = detectFilmFromFilename(filename);
    const film = typeof item.film === 'string' && item.film.trim()
        ? item.film.trim()
        : (typeof item.series === 'string' && item.series.trim()
            ? item.series.trim()
            : inferredFilm);

    const dateLabel = typeof item.dateLabel === 'string' && item.dateLabel.trim()
        ? item.dateLabel.trim()
        : (item.capturedAt
            ? formatExifTimestamp(item.capturedAt)
            : detectDateFromFilename(filename));

    const palette = Array.isArray(item.palette)
        ? item.palette
            .filter((hex) => typeof hex === 'string' && /^#[0-9a-f]{3,8}$/i.test(hex.trim()))
            .slice(0, 5)
        : [];

    const moods = Array.isArray(item.moods)
        ? item.moods.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim())
        : [];

    return {
        ...item,
        id: getGalleryItemId(item, index),
        display: typeof item.display === 'string' ? item.display.trim() : '',
        width: width > 0 ? width : 0,
        height: height > 0 ? height : 0,
        variants,
        title: typeof item.title === 'string' ? item.title.trim() : '',
        caption: typeof item.story === 'string' && item.story.trim()
            ? item.story.trim()
            : (typeof item.caption === 'string' ? item.caption.trim() : ''),
        alt: typeof item.alt === 'string' ? item.alt.trim() : '',
        series: typeof item.series === 'string' ? item.series.trim() : '',
        year: typeof item.year === 'string' || Number.isFinite(item.year)
            ? String(item.year)
            : (dateLabel ? dateLabel.slice(0, 4) : ''),
        film,
        dateLabel,
        city: typeof item.city === 'string' ? item.city.trim() : '',
        camera: typeof item.camera === 'string' ? item.camera.trim() : '',
        lqip: typeof item.lqip === 'string' ? item.lqip.trim() : '',
        palette,
        moods,
        featured: item.featured === true,
        featuredRank: Number.isFinite(Number(item.featuredRank)) ? Number(item.featuredRank) : Number.POSITIVE_INFINITY,
        isClutter: item.inbox === true || isClutterFilename(filename),
        exif: item.exif && typeof item.exif === 'object' ? item.exif : null,
    };
}

export function getItemSrcset(item) {
    if (typeof item.srcset === 'string' && item.srcset.trim()) {
        return item.srcset.trim();
    }

    return item.variants
        .map((variant) => `${variant.url} ${variant.width}w`)
        .join(', ');
}

export async function fetchJsonResponse(
    url,
    {
        signal,
        timeoutMs = REQUEST_TIMEOUT_MS,
    } = {}
) {
    const scope = createAbortScope(signal, timeoutMs);
    try {
        const response = await fetch(url, { signal: scope.signal });
        if (!response.ok) {
            throw new Error(`${url} returned HTTP ${response.status}`);
        }
        return {
            data: await response.json(),
            response,
        };
    } catch (error) {
        if (scope.timedOut()) {
            throw createTimeoutError(`${url} timed out`);
        }
        throw error;
    } finally {
        scope.cleanup();
    }
}

export async function fetchJson(url, options) {
    const { data } = await fetchJsonResponse(url, options);
    return data;
}

export function loadImageSource(
    image,
    source,
    {
        signal,
        timeoutMs = IMAGE_TIMEOUT_MS,
    } = {}
) {
    return new Promise((resolve, reject) => {
        let settled = false;

        const cleanup = () => {
            image.onload = null;
            image.onerror = null;
            signal?.removeEventListener('abort', handleAbort);
            window.clearTimeout(timer);
        };

        const finish = (callback, value) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            callback(value);
        };

        const handleAbort = () => {
            image.removeAttribute('src');
            finish(reject, signal?.reason || createAbortError());
        };

        const timer = window.setTimeout(() => {
            image.removeAttribute('src');
            finish(reject, createTimeoutError(`Image timed out: ${source}`));
        }, timeoutMs);

        image.onload = () => finish(resolve, image);
        image.onerror = () => {
            const error = new Error(`Image failed to load: ${source}`);
            error.name = 'ImageLoadError';
            finish(reject, error);
        };

        if (signal?.aborted) {
            handleAbort();
            return;
        }
        signal?.addEventListener('abort', handleAbort, { once: true });
        image.src = source;
    });
}
