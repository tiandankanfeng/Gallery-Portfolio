document.addEventListener('DOMContentLoaded', () => {
    const MAX_THUMBNAIL_CONCURRENCY = 5;
    const SCROLL_THRESHOLD = 100;
    const SENTINEL_ROOT_MARGIN = 600;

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

    if (!galleryElement || !loadingElement || !loadMoreButton || !modal || !modalImage || !exifInfo) {
        console.error('Gallery initialization failed: required DOM nodes are missing.');
        return;
    }

    const loadingText = loadingElement.querySelector(
        '.loading-text, span:not(.loading-spinner)'
    );

    let imageUrls = [];
    let imageRecords = [];
    let columnElements = [];
    let columnScores = [];
    let columnCount = 0;
    let imagesPerLoad = 10;
    let currentIndex = 0;
    let successfulImages = 0;
    let failedImages = 0;
    let invalidImages = 0;
    let catalogTruncated = false;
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
    let modalRequestId = 0;
    let currentExifController = null;
    let currentModalPreloader = null;
    let modalActive = false;
    let focusBeforeModal = null;
    let modalOriginalStatus = '';
    let modalExifStatus = '';
    let fallbackHiddenSiblings = [];

    galleryElement.style.removeProperty('margin-top');

    function getLayout(width) {
        if (width < 420) return { columns: 1, batchSize: 8 };
        if (width < 600) return { columns: 2, batchSize: 10 };
        if (width < 900) return { columns: 3, batchSize: 15 };
        if (width < 1200) return { columns: 4, batchSize: 20 };
        if (width < 1500) return { columns: 5, batchSize: 23 };
        return { columns: 6, batchSize: 25 };
    }

    function getEstimatedHeight(record) {
        const { naturalWidth, naturalHeight } = record.image;
        if (naturalWidth > 0 && naturalHeight > 0) {
            return naturalHeight / naturalWidth;
        }
        if (record.item.width > 0 && record.item.height > 0) {
            return record.item.height / record.item.width;
        }
        return 1;
    }

    function getShortestColumnIndex() {
        let shortestIndex = 0;
        for (let index = 1; index < columnScores.length; index += 1) {
            if (columnScores[index] < columnScores[shortestIndex]) {
                shortestIndex = index;
            }
        }
        return shortestIndex;
    }

    function placeRecord(record) {
        if (!record.wrapper || record.status === 'failed' || columnElements.length === 0) {
            return;
        }

        const targetIndex = getShortestColumnIndex();
        const score = getEstimatedHeight(record);
        columnElements[targetIndex].appendChild(record.wrapper);
        columnScores[targetIndex] += score;
        record.columnIndex = targetIndex;
        record.score = score;
    }

    function rebuildColumns(nextColumnCount) {
        const focusedRecord = imageRecords.find(
            (record) => record?.wrapper === document.activeElement
        );
        columnCount = nextColumnCount;
        columnElements = [];
        columnScores = Array(columnCount).fill(0);

        const fragment = document.createDocumentFragment();
        for (let index = 0; index < columnCount; index += 1) {
            const column = document.createElement('div');
            column.className = 'column';
            columnElements.push(column);
            fragment.appendChild(column);
        }

        galleryElement.replaceChildren(fragment);

        imageRecords
            .filter((record) => record && record.status !== 'failed')
            .sort((a, b) => a.index - b.index)
            .forEach(placeRecord);

        if (focusedRecord?.wrapper?.isConnected) {
            focusedRecord.wrapper.focus({ preventScroll: true });
        }
    }

    function updateColumns(force = false) {
        const layout = getLayout(window.innerWidth);
        imagesPerLoad = layout.batchSize;

        if (force || layout.columns !== columnCount || columnElements.length === 0) {
            rebuildColumns(layout.columns);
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
        galleryElement.setAttribute('aria-busy', String(state === 'loading' || isLoading));

        const showLoading = state === 'loading';
        loadingElement.classList.toggle('hidden', !showLoading);
        loadingElement.hidden = !showLoading;

        if (state === 'success' || state === 'partial') {
            galleryElement.style.opacity = '1';
        }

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
        const hasMore = currentIndex < imageUrls.length;
        loadMoreButton.classList.toggle('loading', isLoading);
        loadMoreButton.disabled = isLoading || !hasMore;
        loadMoreButton.hidden = !hasMore;
        loadMoreButton.textContent = isLoading ? '加载中…' : '加载更多';
        galleryElement.setAttribute('aria-busy', String(viewState === 'loading' || isLoading));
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
        return messages.join(' ');
    }

    function revealFirstImage() {
        if (viewState === 'loading') {
            setViewState('success');
        }
    }

    function finishBatch(generation) {
        if (generation !== galleryGeneration) {
            return;
        }

        isLoading = false;
        updateLoadMoreButton();

        if (successfulImages === 0 && currentIndex >= imageUrls.length) {
            if (failedImages + invalidImages > 0) {
                setViewState('fatal', '照片未能加载，请检查图片地址后重试。');
            } else {
                setViewState('empty', '暂时没有可展示的照片。');
            }
            return;
        }

        if (failedImages + invalidImages > 0 || catalogTruncated) {
            setViewState('partial', getPartialMessage());
        } else {
            setViewState('success');
        }

        scheduleSentinelCheck();
    }

    function createImageRecord(item, index, generation) {
        const wrapper = document.createElement('button');
        const image = document.createElement('img');
        const knownRatio = item.width > 0 && item.height > 0
            ? item.width / item.height
            : 1;
        const record = {
            index,
            item,
            wrapper,
            image,
            status: 'loading',
            cancel: null,
            columnIndex: -1,
            score: 0,
        };

        wrapper.type = 'button';
        wrapper.className = 'gallery-item is-loading';
        wrapper.disabled = true;
        wrapper.style.aspectRatio = String(knownRatio);
        wrapper.setAttribute('aria-label', `查看照片 ${index + 1}`);

        image.alt = `照片 ${index + 1}`;
        image.loading = 'eager';
        image.decoding = 'async';
        image.fetchPriority = index < Math.max(columnCount, 4) ? 'high' : 'auto';

        wrapper.appendChild(image);
        wrapper.addEventListener('click', () => openModal(item));

        imageRecords[index] = record;
        placeRecord(record);

        return new Promise((resolve) => {
            const sources = [...new Set([
                item.thumbnail || item.original,
                item.original,
            ].filter(Boolean))];
            let sourceIndex = 0;
            let settled = false;

            const cleanupAttempt = () => {
                image.onload = null;
                image.onerror = null;
            };

            const settle = (succeeded, error = null) => {
                if (settled) return;
                settled = true;
                cleanupAttempt();
                record.cancel = null;

                if (generation !== galleryGeneration) {
                    wrapper.remove();
                    resolve();
                    return;
                }

                if (succeeded) {
                    record.status = 'loaded';
                    wrapper.classList.remove('is-loading');
                    wrapper.disabled = false;
                    image.classList.add('loaded');
                    if (image.naturalWidth > 0 && image.naturalHeight > 0) {
                        wrapper.style.aspectRatio =
                            String(image.naturalWidth / image.naturalHeight);
                    }
                    if (record.columnIndex >= 0) {
                        const nextScore = getEstimatedHeight(record);
                        columnScores[record.columnIndex] += nextScore - record.score;
                        record.score = nextScore;
                    }
                    successfulImages += 1;
                    revealFirstImage();
                } else {
                    record.status = 'failed';
                    if (record.columnIndex >= 0) {
                        columnScores[record.columnIndex] = Math.max(
                            0,
                            columnScores[record.columnIndex] - record.score
                        );
                    }
                    record.columnIndex = -1;
                    record.score = 0;
                    wrapper.remove();
                    failedImages += 1;
                    console.error(
                        `Error loading image: ${item.thumbnail || item.original}`,
                        error
                    );
                }
                resolve();
            };

            const tryNextSource = () => {
                cleanupAttempt();
                if (sourceIndex >= sources.length) {
                    image.removeAttribute('src');
                    settle(false, new Error('All image sources failed'));
                    return;
                }

                const source = sources[sourceIndex];
                sourceIndex += 1;
                image.onload = () => {
                    image.decode?.().catch?.(() => {});
                    settle(true);
                };
                image.onerror = () => tryNextSource();
                image.src = source;
            };

            record.cancel = () => settle(false, new Error('Image load cancelled'));
            tryNextSource();
        });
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

    async function loadNextImages() {
        if (isLoading || currentIndex >= imageUrls.length) {
            return;
        }

        const generation = galleryGeneration;
        const startIndex = currentIndex;
        const endIndex = Math.min(startIndex + imagesPerLoad, imageUrls.length);
        const indexes = Array.from(
            { length: endIndex - startIndex },
            (_, offset) => startIndex + offset
        );

        currentIndex = endIndex;
        isLoading = true;
        updateLoadMoreButton();

        await runWithConcurrency(
            indexes,
            MAX_THUMBNAIL_CONCURRENCY,
            (index) => {
                if (generation !== galleryGeneration || !imageUrls[index]) {
                    return Promise.resolve();
                }
                return createImageRecord(imageUrls[index], index, generation);
            }
        );

        finishBatch(generation);
    }

    async function fetchJson(url, signal) {
        const { data } = await fetchJsonResponse(url, signal);
        return data;
    }

    async function fetchJsonResponse(url, signal) {
        const response = await fetch(url, { signal });
        if (!response.ok) {
            throw new Error(`${url} returned HTTP ${response.status}`);
        }
        return {
            data: await response.json(),
            response,
        };
    }

    function resetGallery() {
        galleryGeneration += 1;
        imageUrls = [];
        imageRecords.forEach((record) => {
            record?.cancel?.();
            if (record?.image) {
                record.image.onload = null;
                record.image.onerror = null;
                record.image.removeAttribute('src');
            }
        });
        imageRecords = [];
        currentIndex = 0;
        successfulImages = 0;
        failedImages = 0;
        invalidImages = 0;
        catalogTruncated = false;
        isLoading = false;
        galleryElement.style.opacity = '';
        rebuildColumns(getLayout(window.innerWidth).columns);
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
            const { data: urls, response } = await fetchJsonResponse('/images', signal);
            if (requestId !== dataRequestId) {
                return;
            }
            catalogTruncated = response.headers.get('x-gallery-truncated') === 'true';
            if (!Array.isArray(urls)) {
                throw new TypeError('/images must return an array');
            }

            invalidImages = urls.filter((item) => (
                !item ||
                typeof item.original !== 'string' ||
                typeof item.thumbnail !== 'string'
            )).length;
            imageUrls = urls.filter((item) => (
                item &&
                typeof item.original === 'string' &&
                typeof item.thumbnail === 'string'
            ));
            if (imageUrls.length === 0) {
                updateLoadMoreButton();
                setViewState(
                    invalidImages > 0 ? 'fatal' : 'empty',
                    invalidImages > 0
                        ? '图片数据格式无效，请检查服务配置后重试。'
                        : '暂时没有可展示的照片。'
                );
                return;
            }

            updateColumns(true);
            await loadNextImages();
        } catch (error) {
            if (requestId !== dataRequestId) {
                return;
            }
            if (error.name === 'AbortError') {
                return;
            }
            console.error('Error loading gallery data:', error);
            isLoading = false;
            updateLoadMoreButton();
            setViewState('fatal', '照片加载失败，请稍后重试。');
        } finally {
            if (requestId === dataRequestId) {
                dataController = null;
            }
        }
    }

    function getExifKey(item) {
        let key = '';
        if (typeof item.key === 'string' && item.key.length > 0) {
            key = item.key;
        } else if (typeof item.original === 'string') {
            try {
                key = decodeURIComponent(new URL(item.original).pathname)
                    .replace(/^\/+/, '');
            } catch {
                key = '';
            }
        }
        return /\.jpe?g$/i.test(key) ? key : '';
    }

    function formatExif(data) {
        const aperture = data.FNumber ? `f/${data.FNumber}` : 'N/A';
        const exposure = Number(data.ExposureTime);
        const shutter = exposure > 0
            ? (exposure < 1 ? `1/${Math.round(1 / exposure)}s` : `${exposure}s`)
            : 'N/A';
        const iso = data.ISO || 'N/A';
        return `光圈 ${aperture} · 快门 ${shutter} · ISO ${iso}`;
    }

    function renderModalStatus() {
        exifInfo.textContent = [modalOriginalStatus, modalExifStatus]
            .filter(Boolean)
            .join(' · ');
    }

    function showModal() {
        if (typeof modal.showModal === 'function') {
            if (!modal.open) {
                modal.showModal();
            }
        } else {
            fallbackHiddenSiblings = Array.from(document.body.children)
                .filter((element) => element !== modal)
                .map((element) => ({
                    element,
                    ariaHidden: element.getAttribute('aria-hidden'),
                }));
            fallbackHiddenSiblings.forEach(({ element }) => {
                element.setAttribute('aria-hidden', 'true');
            });
            modal.setAttribute('open', '');
            modal.style.display = 'grid';
        }
        modal.setAttribute('aria-hidden', 'false');
        document.body.classList.add('no-scroll');
        closeButton?.focus({ preventScroll: true });
    }

    function restoreModalFocus() {
        const target = focusBeforeModal;
        focusBeforeModal = null;
        if (target && target.isConnected && typeof target.focus === 'function') {
            requestAnimationFrame(() => target.focus({ preventScroll: true }));
        }
    }

    function cleanupModal() {
        modalActive = false;
        modalRequestId += 1;
        currentExifController?.abort();
        currentExifController = null;
        if (currentModalPreloader) {
            currentModalPreloader.onload = null;
            currentModalPreloader.onerror = null;
            currentModalPreloader.src = '';
            currentModalPreloader = null;
        }
        modalImage.onload = null;
        modalImage.onerror = null;
        modalImage.removeAttribute('src');
        modalImage.classList.remove('loaded');
        modalImage.style.visibility = 'hidden';
        modalImage.alt = '';
        modalOriginalStatus = '';
        modalExifStatus = '';
        exifInfo.textContent = '';
        fallbackHiddenSiblings.forEach(({ element, ariaHidden }) => {
            if (ariaHidden === null) {
                element.removeAttribute('aria-hidden');
            } else {
                element.setAttribute('aria-hidden', ariaHidden);
            }
        });
        fallbackHiddenSiblings = [];
        modal.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('no-scroll');
    }

    function closeModal() {
        if (!modalActive && !modal.open && !modal.hasAttribute('open')) {
            return;
        }

        cleanupModal();
        if (typeof modal.close === 'function' && modal.open) {
            modal.close();
        } else {
            modal.removeAttribute('open');
            modal.style.display = 'none';
        }
        restoreModalFocus();
    }

    async function openModal(item) {
        const requestId = modalRequestId + 1;
        modalRequestId = requestId;

        if (!modalActive) {
            focusBeforeModal = document.activeElement;
        }
        modalActive = true;
        currentExifController?.abort();
        currentExifController = null;
        if (currentModalPreloader) {
            currentModalPreloader.onload = null;
            currentModalPreloader.onerror = null;
            currentModalPreloader.src = '';
        }

        modalImage.onload = null;
        modalImage.onerror = null;
        modalImage.removeAttribute('src');
        modalImage.classList.remove('loaded');
        const itemIndex = imageUrls.indexOf(item);
        const record = imageRecords[itemIndex];
        const previewSource = record?.image?.currentSrc
            || record?.image?.src
            || item.thumbnail;
        modalImage.style.visibility = previewSource ? 'visible' : 'hidden';
        modalImage.alt = `照片 ${itemIndex + 1}`;
        if (previewSource) {
            modalImage.src = previewSource;
            modalImage.classList.add('loaded');
        }
        modalOriginalStatus = '正在加载原图…';
        modalExifStatus = '正在加载拍摄参数…';
        renderModalStatus();

        showModal();

        const preloader = new Image();
        currentModalPreloader = preloader;
        preloader.loading = 'eager';
        preloader.decoding = 'async';
        preloader.fetchPriority = 'high';
        preloader.onload = async () => {
            try {
                await preloader.decode?.();
            } catch {
                // The load event already confirms the image is displayable.
            }
            if (requestId !== modalRequestId || !modalActive) {
                return;
            }
            modalImage.src = item.original;
            modalImage.style.visibility = 'visible';
            modalImage.classList.add('loaded');
            modalOriginalStatus = '';
            renderModalStatus();
        };
        preloader.onerror = () => {
            if (requestId !== modalRequestId || !modalActive) {
                return;
            }
            if (!previewSource) {
                modalImage.style.visibility = 'hidden';
            }
            modalOriginalStatus = previewSource
                ? '原图加载失败，正在显示预览图。'
                : '原图加载失败。';
            renderModalStatus();
        };
        preloader.src = item.original;

        const key = getExifKey(item);
        if (!key) {
            modalExifStatus = '拍摄参数暂不可用。';
            renderModalStatus();
            return;
        }

        const exifController = new AbortController();
        currentExifController = exifController;
        try {
            const data = await fetchJson(
                `/exif/${encodeURIComponent(key)}`,
                exifController.signal
            );
            if (requestId === modalRequestId && modalActive) {
                modalExifStatus = formatExif(data);
                renderModalStatus();
            }
        } catch (error) {
            if (error.name !== 'AbortError' && requestId === modalRequestId && modalActive) {
                console.error('Error fetching EXIF data:', error);
                modalExifStatus = '拍摄参数加载失败。';
                renderModalStatus();
            }
        } finally {
            if (currentExifController === exifController) {
                currentExifController = null;
            }
        }
    }

    function scheduleSentinelCheck() {
        requestAnimationFrame(() => {
            if (
                !isLoading &&
                currentIndex < imageUrls.length &&
                sentinel &&
                sentinel.getBoundingClientRect().top <=
                    window.innerHeight + SENTINEL_ROOT_MARGIN
            ) {
                loadNextImages();
            }
        });
    }

    function setupSentinelObserver() {
        if (!sentinel || !('IntersectionObserver' in window)) {
            return;
        }
        sentinelObserver = new IntersectionObserver((entries) => {
            if (
                entries.some((entry) => entry.isIntersecting) &&
                !isLoading &&
                currentIndex < imageUrls.length
            ) {
                loadNextImages();
            }
        }, {
            rootMargin: `${SENTINEL_ROOT_MARGIN}px 0px`,
        });
        sentinelObserver.observe(sentinel);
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

        if (header) {
            header.classList.toggle('is-hidden', headerHidden);
        }
        lastScrollY = currentScrollY;
    }

    loadMoreButton.addEventListener('click', loadNextImages);
    retryButton?.addEventListener('click', loadGalleryData);
    closeButton?.addEventListener('click', closeModal);
    modal.addEventListener('click', (event) => {
        if (event.target === modal) {
            closeModal();
        }
    });
    modal.addEventListener('cancel', (event) => {
        event.preventDefault();
        closeModal();
    });
    modal.addEventListener('close', () => {
        if (modalActive) {
            cleanupModal();
            restoreModalFocus();
        }
    });
    document.addEventListener('keydown', (event) => {
        if (
            event.key === 'Tab'
            && modalActive
            && typeof modal.showModal !== 'function'
        ) {
            event.preventDefault();
            closeButton?.focus({ preventScroll: true });
            return;
        }
        if (event.key === 'Escape' && modalActive) {
            event.preventDefault();
            closeModal();
        }
    });
    window.addEventListener('resize', () => {
        if (resizeFrame) {
            return;
        }
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = 0;
            galleryElement.style.removeProperty('margin-top');
            updateColumns();
        });
    }, { passive: true });
    window.addEventListener('scroll', () => {
        if (!scrollFrame) {
            scrollFrame = requestAnimationFrame(updateHeaderForScroll);
        }
    }, { passive: true });
    header?.addEventListener('focusin', () => {
        headerHidden = false;
        accumulatedScroll = 0;
        header.classList.remove('is-hidden');
    });

    updateColumns(true);
    setupSentinelObserver();
    loadGalleryData();
});
