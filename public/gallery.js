import {
    getConnectionProfile,
    getGalleryItemId,
    getGalleryItemLabel,
    getItemSrcset,
    fetchJsonResponse,
    loadImageSource,
    normalizeGalleryItem,
} from './gallery-data.js';
import { GalleryViewer } from './gallery-viewer.js';
import { MasonryLayout } from './masonry-layout.js';

document.addEventListener('DOMContentLoaded', () => {
    const SCROLL_THRESHOLD = 100;
    const CATALOG_PAGE_LIMIT = 40;
    const MAX_DEEP_LINK_PAGE_LOOKUPS = 5;

    const galleryElement = document.getElementById('gallery');
    const loadingElement = document.getElementById('loading');
    const loadMoreButton = document.getElementById('load-more');
    const statusElement = document.getElementById('gallery-status');
    const statusMessage = document.getElementById('gallery-message');
    const retryButton = document.getElementById('retry-load');
    const sentinel = document.getElementById('gallery-sentinel');
    const header = document.querySelector('header');
    const modal = document.getElementById('myModal');
    const modalImage = document.getElementById('img01');
    const exifInfo = document.getElementById('exif-info');
    const closeButton = modal?.querySelector('.close');
    const previousButton = document.getElementById('modal-previous');
    const nextButton = document.getElementById('modal-next');
    const modalCounter = document.getElementById('modal-counter');
    const modalTitle = document.getElementById('modal-photo-title');
    const modalCaption = document.getElementById('modal-caption');
    const modalLoadStatus = document.getElementById('modal-load-status');
    const modalStage = modal?.querySelector('.modal-stage');

    const requiredNodes = [
        galleryElement,
        loadingElement,
        loadMoreButton,
        modal,
        modalImage,
        exifInfo,
        closeButton,
        previousButton,
        nextButton,
        modalCounter,
        modalTitle,
        modalCaption,
        modalLoadStatus,
        modalStage,
    ];
    if (requiredNodes.some((node) => !node)) {
        console.error('Gallery initialization failed: required DOM nodes are missing.');
        return;
    }

    const loadingText = loadingElement.querySelector(
        '.loading-text, span:not(.loading-spinner)'
    );
    const masonry = new MasonryLayout(galleryElement);

    let imageUrls = [];
    let imageRecords = [];
    let columnCount = 1;
    let imagesPerLoad = 8;
    let currentIndex = 0;
    let successfulImages = 0;
    let failedImages = 0;
    let invalidImages = 0;
    let catalogTruncated = false;
    let catalogLoadError = false;
    let catalogNextCursor = null;
    let catalogUsesPagination = false;
    let catalogFetchPromise = null;
    let catalogController = null;
    let isLoading = false;
    let viewState = 'loading';
    let dataRequestId = 0;
    let dataController = null;
    let galleryGeneration = 0;
    let resizeFrame = 0;
    let scrollFrame = 0;
    let lastScrollY = Math.max(0, window.scrollY);
    let accumulatedScroll = 0;
    let headerHidden = false;
    let sentinelObserver = null;
    let autoLoadSuspended = false;
    let connectionProfile = getConnectionProfile();

    const viewer = new GalleryViewer({
        dialog: modal,
        image: modalImage,
        closeButton,
        previousButton,
        nextButton,
        counter: modalCounter,
        title: modalTitle,
        caption: modalCaption,
        loadStatus: modalLoadStatus,
        exifInfo,
        stage: modalStage,
        getPreviewSource(index) {
            const record = imageRecords[index];
            return record?.image?.currentSrc
                || record?.image?.src
                || imageUrls[index]?.thumbnail
                || '';
        },
        shouldPrefetch() {
            return !connectionProfile.saveData && !connectionProfile.slow;
        },
        hasMoreItems() {
            return Boolean(catalogNextCursor);
        },
        requestMoreItems() {
            return loadMoreCatalogForViewer();
        },
    });

    function getLayout(width) {
        if (width < 420) return { columns: 1, batchSize: 8 };
        if (width < 600) return { columns: 2, batchSize: 10 };
        if (width < 900) return { columns: 3, batchSize: 15 };
        if (width < 1200) return { columns: 4, batchSize: 20 };
        if (width < 1500) return { columns: 5, batchSize: 23 };
        return { columns: 6, batchSize: 25 };
    }

    function updateLayout({ force = false, preserveAnchor = false } = {}) {
        const layout = getLayout(window.innerWidth);
        imagesPerLoad = Math.min(layout.batchSize, connectionProfile.batchCap);
        const columnsChanged = layout.columns !== columnCount;
        columnCount = layout.columns;
        masonry.setColumnCount(columnCount);
        if (force || columnsChanged || imageRecords.length > 0) {
            masonry.layoutNow({ preserveAnchor });
        }
    }

    function setLoadingCopy(copy) {
        if (loadingText) {
            loadingText.textContent = copy;
        }
    }

    function setViewState(state, message = '') {
        viewState = state;
        document.body.dataset.galleryState = state;
        galleryElement.dataset.state = state;

        const busy = state === 'loading' || state === 'media-loading' || isLoading;
        galleryElement.setAttribute('aria-busy', String(busy));

        const showLoading = state === 'loading';
        loadingElement.classList.toggle('hidden', !showLoading);
        loadingElement.hidden = !showLoading;

        const showStatus = state === 'empty' || state === 'partial' || state === 'fatal';
        if (statusElement) {
            statusElement.hidden = !showStatus;
            statusElement.dataset.state = state === 'fatal' ? 'error' : state;
            statusElement.classList.toggle('is-error', state === 'fatal');
            statusElement.classList.toggle('is-partial', state === 'partial');
        }
        if (statusMessage) {
            statusMessage.textContent = showStatus ? message : '';
            statusMessage.setAttribute('role', state === 'fatal' ? 'alert' : 'status');
        }
        if (retryButton) {
            retryButton.hidden = state !== 'fatal';
        }
    }

    function updateLoadMoreButton() {
        const hasCatalog = imageUrls.length > 0 || Boolean(catalogNextCursor);
        const hasMore = currentIndex < imageUrls.length || Boolean(catalogNextCursor);
        loadMoreButton.classList.toggle('loading', isLoading);
        loadMoreButton.hidden = !hasCatalog;
        loadMoreButton.disabled = isLoading || !hasMore;

        if (isLoading) {
            loadMoreButton.textContent = '加载中…';
        } else if (hasMore) {
            loadMoreButton.textContent = imageUrls.length > 0
                ? '加载更多'
                : '继续读取目录';
        } else {
            loadMoreButton.textContent = `已显示全部 ${successfulImages} 张`;
        }

        galleryElement.setAttribute(
            'aria-busy',
            String(viewState === 'loading' || viewState === 'media-loading' || isLoading)
        );
    }

    function getPartialMessage() {
        const messages = [];
        const problems = failedImages + invalidImages;
        if (problems > 0) {
            messages.push(`已显示可用照片，${problems} 张加载失败。`);
        }
        if (catalogTruncated) {
            messages.push(`照片数量较多，已读取前 ${imageUrls.length} 张。`);
        }
        if (catalogLoadError) {
            messages.push('后续照片暂时无法读取，请重试。');
        }
        if (catalogNextCursor && currentIndex >= imageUrls.length) {
            messages.push(
                imageUrls.length === 0
                    ? '暂未找到可展示照片，目录仍可继续读取。'
                    : '目录中还有待检查项目，可继续读取。'
            );
        }
        return messages.join(' ');
    }

    function appendCatalogItems(rawItems) {
        if (!Array.isArray(rawItems)) {
            throw new TypeError('Gallery catalog must return an array of items');
        }

        const startIndex = imageUrls.length;
        const normalizedItems = rawItems.map((item, index) => (
            normalizeGalleryItem(item, startIndex + index)
        ));
        invalidImages += normalizedItems.filter((item) => item === null).length;

        const knownItems = new Set(imageUrls.map((item, index) => (
            item.key || item.original || getGalleryItemId(item, index)
        )));
        let addedItems = 0;
        normalizedItems.filter(Boolean).forEach((item, index) => {
            const signature = item.key
                || item.original
                || getGalleryItemId(item, startIndex + index);
            if (knownItems.has(signature)) {
                return;
            }
            knownItems.add(signature);
            imageUrls.push(item);
            addedItems += 1;
        });

        return addedItems;
    }

    function getCatalogPageUrl(cursor = '') {
        const url = new URL('/images', window.location.origin);
        url.searchParams.set('limit', String(CATALOG_PAGE_LIMIT));
        if (cursor) {
            url.searchParams.set('cursor', cursor);
        }
        return url;
    }

    async function fetchNextCatalogPage(generation) {
        if (!catalogUsesPagination || !catalogNextCursor) {
            return 0;
        }
        if (catalogFetchPromise) {
            return catalogFetchPromise;
        }

        const requestedCursor = catalogNextCursor;
        const controller = new AbortController();
        catalogController = controller;
        const request = (async () => {
            const { data } = await fetchJsonResponse(
                getCatalogPageUrl(requestedCursor),
                { signal: controller.signal }
            );
            if (generation !== galleryGeneration) {
                return 0;
            }
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                throw new TypeError('Paginated gallery catalog is invalid');
            }

            const nextCursor = typeof data.nextCursor === 'string'
                && data.nextCursor.length > 0
                ? data.nextCursor
                : null;
            if (nextCursor === requestedCursor) {
                throw new TypeError('Gallery catalog returned a repeated cursor');
            }

            const addedItems = appendCatalogItems(data.items);
            catalogNextCursor = nextCursor;
            catalogLoadError = false;
            if (data.truncated === true && !nextCursor) {
                catalogTruncated = true;
            }
            viewer.setItems(imageUrls);
            updateLoadMoreButton();
            return addedItems;
        })();

        catalogFetchPromise = request;
        try {
            return await request;
        } finally {
            if (catalogFetchPromise === request) {
                catalogFetchPromise = null;
            }
            if (catalogController === controller) {
                catalogController = null;
            }
        }
    }

    async function ensureCatalogItems(generation) {
        let lookups = 0;
        while (
            generation === galleryGeneration
            && currentIndex >= imageUrls.length
            && catalogNextCursor
            && lookups < MAX_DEEP_LINK_PAGE_LOOKUPS
        ) {
            lookups += 1;
            await fetchNextCatalogPage(generation);
        }
    }

    async function loadMoreCatalogForViewer() {
        const generation = galleryGeneration;
        const startingCount = imageUrls.length;
        let lookups = 0;

        try {
            while (
                generation === galleryGeneration
                && imageUrls.length === startingCount
                && catalogNextCursor
                && lookups < MAX_DEEP_LINK_PAGE_LOOKUPS
            ) {
                lookups += 1;
                await fetchNextCatalogPage(generation);
            }
        } catch (error) {
            if (error.name === 'AbortError' || generation !== galleryGeneration) {
                return 0;
            }
            console.error('Error loading more viewer items:', error);
            catalogLoadError = true;
            updateLoadMoreButton();
            if (successfulImages > 0) {
                setViewState('partial', getPartialMessage());
            }
            throw error;
        }

        const addedItems = Math.max(0, imageUrls.length - startingCount);
        if (addedItems > 0 && successfulImages > 0) {
            if (failedImages + invalidImages > 0 || catalogTruncated) {
                setViewState('partial', getPartialMessage());
            } else {
                setViewState('success');
            }
        }
        return addedItems;
    }

    async function resolveDeepLink(generation) {
        const requestedId = new URL(window.location.href).searchParams.get('photo');
        if (!requestedId || viewer.openFromLocation()) {
            return;
        }

        let lookups = 0;
        try {
            while (
                generation === galleryGeneration
                && catalogNextCursor
                && lookups < MAX_DEEP_LINK_PAGE_LOOKUPS
                && new URL(window.location.href).searchParams.get('photo')
                    === requestedId
            ) {
                lookups += 1;
                await fetchNextCatalogPage(generation);
                if (viewer.openFromLocation()) {
                    return;
                }
            }
        } catch (error) {
            if (error.name === 'AbortError' || generation !== galleryGeneration) {
                return;
            }
            console.error('Error resolving gallery deep link:', error);
            catalogLoadError = true;
            updateLoadMoreButton();
            if (successfulImages > 0) {
                setViewState('partial', getPartialMessage());
            }
        }
    }

    function revealFirstImage() {
        if (viewState === 'loading' || viewState === 'media-loading') {
            setViewState('success');
        }
    }

    function finishBatch(generation) {
        if (generation !== galleryGeneration) {
            return;
        }

        isLoading = false;
        updateLoadMoreButton();

        if (
            successfulImages === 0
            && currentIndex >= imageUrls.length
            && !catalogNextCursor
        ) {
            if (failedImages + invalidImages > 0) {
                setViewState('fatal', '照片未能加载，请检查图片地址后重试。');
            } else {
                setViewState('empty', '暂时没有可展示的照片。');
            }
            return;
        }

        if (
            failedImages + invalidImages > 0
            || catalogTruncated
            || catalogLoadError
        ) {
            setViewState('partial', getPartialMessage());
        } else {
            setViewState('success');
        }
    }

    function createImageRecord(item, index, generation) {
        const wrapper = document.createElement('button');
        const image = document.createElement('img');
        const label = getGalleryItemLabel(item, index);
        const knownRatio = item.width > 0 && item.height > 0
            ? item.width / item.height
            : 1;
        const controller = new AbortController();
        const record = {
            index,
            item,
            wrapper,
            image,
            status: 'loading',
            columnIndex: -1,
            controller,
            generation,
        };

        wrapper.type = 'button';
        wrapper.className = 'gallery-item is-loading';
        wrapper.disabled = true;
        wrapper.style.aspectRatio = String(knownRatio);
        wrapper.setAttribute('aria-label', `查看${label}`);

        image.alt = item.alt || label;
        if (item.width > 0 && item.height > 0) {
            image.width = item.width;
            image.height = item.height;
        }
        image.loading = 'eager';
        image.decoding = 'async';
        image.fetchPriority = index < (
            connectionProfile.slow ? 2 : Math.max(columnCount, 4)
        ) ? 'high' : 'auto';
        const srcset = getItemSrcset(item);
        if (srcset) {
            image.srcset = srcset;
        }

        wrapper.appendChild(image);
        wrapper.addEventListener('click', () => viewer.open(index, wrapper));

        imageRecords[index] = record;
        masonry.add(record);
        return record;
    }

    async function loadImageRecord(record) {
        const {
            item,
            image,
            wrapper,
            controller,
            generation,
        } = record;
        const sources = [...new Set([
            item.thumbnail || item.original,
            item.original,
        ].filter(Boolean))];
        let lastError = null;

        for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
            if (sourceIndex > 0) {
                image.removeAttribute('srcset');
            }
            try {
                await loadImageSource(image, sources[sourceIndex], {
                    signal: controller.signal,
                });
                try {
                    await image.decode();
                } catch {
                    // The load event already confirms the image is displayable.
                }
                if (generation !== galleryGeneration) {
                    return;
                }

                record.status = 'loaded';
                wrapper.classList.remove('is-loading');
                wrapper.disabled = false;
                image.classList.add('loaded');
                if (
                    image.naturalWidth > 0
                    && image.naturalHeight > 0
                    && (!item.width || !item.height)
                ) {
                    item.width = image.naturalWidth;
                    item.height = image.naturalHeight;
                }
                successfulImages += 1;
                masonry.schedule({ preserveAnchor: window.scrollY > 0 });
                revealFirstImage();
                return;
            } catch (error) {
                lastError = error;
                if (error.name === 'AbortError' || generation !== galleryGeneration) {
                    return;
                }
            }
        }

        if (generation !== galleryGeneration) {
            return;
        }
        record.status = 'failed';
        failedImages += 1;
        masonry.remove(record);
        console.error(
            `Error loading image: ${item.thumbnail || item.original}`,
            lastError
        );
    }

    async function runWithConcurrency(items, concurrency, worker) {
        let nextIndex = 0;
        const workerCount = Math.min(concurrency, items.length);
        const workers = Array.from({ length: workerCount }, async () => {
            while (nextIndex < items.length) {
                const itemIndex = nextIndex;
                nextIndex += 1;
                await worker(items[itemIndex]);
            }
        });
        await Promise.all(workers);
    }

    async function loadNextImages(source = 'manual') {
        if (
            isLoading
            || (currentIndex >= imageUrls.length && !catalogNextCursor)
            || (source === 'auto' && !connectionProfile.autoLoad)
        ) {
            return;
        }

        const generation = galleryGeneration;
        isLoading = true;
        updateLoadMoreButton();

        try {
            await ensureCatalogItems(generation);
            if (generation !== galleryGeneration) {
                return;
            }
            if (currentIndex >= imageUrls.length) {
                isLoading = false;
                updateLoadMoreButton();
                if (catalogTruncated || catalogNextCursor) {
                    setViewState('partial', getPartialMessage());
                }
                return;
            }

            const startIndex = currentIndex;
            const endIndex = Math.min(
                startIndex + imagesPerLoad,
                imageUrls.length
            );
            const records = Array.from(
                { length: endIndex - startIndex },
                (_, offset) => {
                    const index = startIndex + offset;
                    return createImageRecord(imageUrls[index], index, generation);
                }
            );

            currentIndex = endIndex;
            masonry.layoutNow();
            await runWithConcurrency(
                records,
                connectionProfile.concurrency,
                loadImageRecord
            );
            finishBatch(generation);
        } catch (error) {
            if (generation !== galleryGeneration || error.name === 'AbortError') {
                return;
            }
            console.error('Error loading the next gallery page:', error);
            catalogLoadError = true;
            isLoading = false;
            updateLoadMoreButton();
            setViewState(
                successfulImages > 0 ? 'partial' : 'fatal',
                successfulImages > 0
                    ? getPartialMessage()
                    : '照片目录响应超时，请稍后重试。'
            );
        }
    }

    function resetGallery() {
        galleryGeneration += 1;
        catalogController?.abort();
        catalogController = null;
        catalogFetchPromise = null;
        imageRecords.forEach((record) => {
            record?.controller?.abort();
            if (record?.image) {
                record.image.onload = null;
                record.image.onerror = null;
                record.image.removeAttribute('src');
            }
        });
        imageUrls = [];
        imageRecords = [];
        viewer.setItems([]);
        currentIndex = 0;
        successfulImages = 0;
        failedImages = 0;
        invalidImages = 0;
        catalogTruncated = false;
        catalogLoadError = false;
        catalogNextCursor = null;
        catalogUsesPagination = false;
        isLoading = false;
        masonry.clear();
        updateLayout({ force: true });
        updateLoadMoreButton();
    }

    async function loadGalleryData() {
        const requestId = dataRequestId + 1;
        dataRequestId = requestId;
        dataController?.abort();
        dataController = new AbortController();
        const { signal } = dataController;

        resetGallery();
        setLoadingCopy('正在整理照片…');
        setViewState('loading');

        try {
            const manifestUrl = document.querySelector(
                'meta[name="gallery-manifest"]'
            )?.content?.trim();
            catalogUsesPagination = !manifestUrl;
            const catalogRequestUrl = manifestUrl || getCatalogPageUrl();
            const { data, response } = await fetchJsonResponse(
                catalogRequestUrl,
                { signal }
            );
            if (requestId !== dataRequestId) {
                return;
            }

            if (catalogUsesPagination) {
                if (Array.isArray(data)) {
                    catalogUsesPagination = false;
                    catalogNextCursor = null;
                    catalogTruncated = (
                        response.headers.get('x-gallery-truncated') === 'true'
                    );
                    appendCatalogItems(data);
                } else if (!data || typeof data !== 'object') {
                    throw new TypeError('Paginated gallery catalog is invalid');
                } else {
                    catalogNextCursor = typeof data.nextCursor === 'string'
                        && data.nextCursor.length > 0
                        ? data.nextCursor
                        : null;
                    catalogTruncated = (
                        data.truncated === true && !catalogNextCursor
                    );
                    appendCatalogItems(data.items);
                    if (imageUrls.length === 0 && catalogNextCursor) {
                        await ensureCatalogItems(galleryGeneration);
                    }
                }
            } else {
                const rawItems = Array.isArray(data) ? data : data?.items;
                catalogTruncated = (
                    response.headers.get('x-gallery-truncated') === 'true'
                    || data?.truncated === true
                );
                appendCatalogItems(rawItems);
            }

            viewer.setItems(imageUrls);
            if (imageUrls.length === 0) {
                updateLoadMoreButton();
                if (catalogNextCursor) {
                    setViewState('partial', getPartialMessage());
                    void resolveDeepLink(galleryGeneration);
                    return;
                }
                setViewState(
                    invalidImages > 0 ? 'fatal' : 'empty',
                    invalidImages > 0
                        ? '图片数据格式无效，请检查服务配置后重试。'
                        : '暂时没有可展示的照片。'
                );
                return;
            }

            updateLayout({ force: true });
            setViewState('media-loading');
            const deepLinkOpened = viewer.openFromLocation();
            if (!deepLinkOpened) {
                void resolveDeepLink(galleryGeneration);
            }
            await loadNextImages('initial');
        } catch (error) {
            if (requestId !== dataRequestId || error.name === 'AbortError') {
                return;
            }
            console.error('Error loading gallery data:', error);
            isLoading = false;
            updateLoadMoreButton();
            setViewState(
                'fatal',
                error.name === 'TimeoutError'
                    ? '照片目录响应超时，请稍后重试。'
                    : '照片加载失败，请稍后重试。'
            );
        } finally {
            if (requestId === dataRequestId) {
                dataController = null;
            }
        }
    }

    function setupSentinelObserver() {
        sentinelObserver?.disconnect();
        sentinelObserver = null;
        if (
            !sentinel
            || !connectionProfile.autoLoad
            || !('IntersectionObserver' in window)
        ) {
            return;
        }

        sentinelObserver = new IntersectionObserver((entries) => {
            if (
                entries.some((entry) => entry.isIntersecting)
                && !autoLoadSuspended
                && !isLoading
                && (
                    currentIndex < imageUrls.length
                    || Boolean(catalogNextCursor)
                )
            ) {
                loadNextImages('auto');
            }
        }, {
            rootMargin: `${connectionProfile.rootMargin}px 0px`,
        });
        sentinelObserver.observe(sentinel);
    }

    function refreshConnectionProfile() {
        connectionProfile = getConnectionProfile();
        document.body.dataset.network = connectionProfile.saveData
            ? 'save-data'
            : (connectionProfile.slow ? 'slow' : 'normal');
        updateLayout({ force: true, preserveAnchor: true });
        setupSentinelObserver();
    }

    function updateHeaderForScroll() {
        scrollFrame = 0;
        const currentScrollY = Math.max(0, window.scrollY);

        if (currentScrollY === 0 || header?.contains(document.activeElement)) {
            accumulatedScroll = 0;
            headerHidden = false;
        } else if (currentScrollY > lastScrollY) {
            accumulatedScroll += currentScrollY - lastScrollY;
            if (accumulatedScroll > SCROLL_THRESHOLD) {
                headerHidden = true;
            }
        } else if (currentScrollY < lastScrollY) {
            accumulatedScroll = 0;
            headerHidden = false;
        }

        header?.classList.toggle('is-hidden', headerHidden);
        lastScrollY = currentScrollY;
    }

    loadMoreButton.addEventListener('click', () => loadNextImages('manual'));
    retryButton?.addEventListener('click', loadGalleryData);
    window.addEventListener('resize', () => {
        if (resizeFrame) {
            return;
        }
        autoLoadSuspended = true;
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = 0;
            galleryElement.style.removeProperty('margin-top');
            updateLayout({ preserveAnchor: true });
            requestAnimationFrame(() => {
                autoLoadSuspended = false;
            });
        });
    }, { passive: true });
    window.addEventListener('scroll', () => {
        if (autoLoadSuspended) {
            lastScrollY = Math.max(0, window.scrollY);
            return;
        }
        if (!scrollFrame) {
            scrollFrame = requestAnimationFrame(updateHeaderForScroll);
        }
    }, { passive: true });
    header?.addEventListener('focusin', () => {
        headerHidden = false;
        accumulatedScroll = 0;
        header.classList.remove('is-hidden');
    });

    const connection = navigator.connection;
    if (typeof connection?.addEventListener === 'function') {
        connection.addEventListener('change', refreshConnectionProfile);
    } else if (typeof connection?.addListener === 'function') {
        connection.addListener(refreshConnectionProfile);
    }

    refreshConnectionProfile();
    loadGalleryData();
});
