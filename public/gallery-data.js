export const REQUEST_TIMEOUT_MS = 12_000;
export const IMAGE_TIMEOUT_MS = 12_000;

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

    return {
        ...item,
        id: getGalleryItemId(item, index),
        width: width > 0 ? width : 0,
        height: height > 0 ? height : 0,
        variants,
        title: typeof item.title === 'string' ? item.title.trim() : '',
        caption: typeof item.caption === 'string' ? item.caption.trim() : '',
        alt: typeof item.alt === 'string' ? item.alt.trim() : '',
        series: typeof item.series === 'string' ? item.series.trim() : '',
        year: typeof item.year === 'string' || Number.isFinite(item.year)
            ? String(item.year)
            : '',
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
