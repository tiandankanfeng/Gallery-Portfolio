import {
    fetchJsonResponse,
    getConnectionProfile,
    getGalleryItemId,
    getGalleryItemLabel,
    getItemSrcset,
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

    // Darkroom Hero & Shelf nodes
    const heroImg = document.getElementById('hero-img');
    const heroMedia = document.getElementById('hero-media');
    const heroKickerText = document.getElementById('hero-kicker-text');
    const heroTitle = document.getElementById('hero-title');
    const heroDesc = document.getElementById('hero-desc');
    const heroExif = document.getElementById('hero-exif');
    const heroPalette = document.getElementById('hero-palette');
    const btnOpenHero = document.getElementById('btn-open-hero');
    const btnHeroNext = document.getElementById('btn-hero-next');
    const btnSerendipity = document.getElementById('btn-serendipity');
    const btnSlideshow = document.getElementById('btn-slideshow');
    const filmTabsEl = document.getElementById('film-tabs');
    const shelfMetaEl = document.getElementById('shelf-meta');
    const toastEl = document.getElementById('darkroom-toast');

    // Lightbox modal nodes
    const modal = document.getElementById('myModal');
    const modalImage = document.getElementById('img01');
    const modalPhotoWrap = document.getElementById('modal-photo-wrap');
    const modalAmbientImg = document.getElementById('modal-ambient-img');
    const slideshowBar = document.getElementById('slideshow-bar');
    const exifInfo = document.getElementById('exif-info');
    const exifGrid = document.getElementById('exif-grid');
    const closeButton = modal?.querySelector('.close');
    const previousButton = document.getElementById('modal-previous');
    const nextButton = document.getElementById('modal-next');
    const zoomButton = document.getElementById('modal-zoom-btn');
    const zoomLabel = document.getElementById('modal-zoom-label');
    const playButton = document.getElementById('modal-play-btn');
    const playLabel = document.getElementById('modal-play-label');
    const infoButton = document.getElementById('modal-info-btn');
    const modalCounter = document.getElementById('modal-counter');
    const modalFilmBadge = document.getElementById('modal-film-badge');
    const modalDateTop = document.getElementById('modal-date-top');
    const modalDateLine = document.getElementById('modal-date-line');
    const modalBarTitle = document.getElementById('modal-bar-title');
    const modalBarMeta = document.getElementById('modal-bar-meta');
    const modalFilmstrip = document.getElementById('modal-filmstrip');
    const modalPaletteSection = document.getElementById('modal-palette-section');
    const modalPalette = document.getElementById('modal-palette');
    const modalTitle = document.getElementById('modal-photo-title');
    const modalCaption = document.getElementById('modal-caption');
    const modalLoadStatus = document.getElementById('modal-load-status');
    const modalRetryHd = document.getElementById('modal-retry-hd');
    const modalHdPill = document.getElementById('modal-hd-pill');
    const modalHdPillText = document.getElementById('modal-hd-pill-text');
    const modalOriginalLink = document.getElementById('modal-original-link');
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

    // Darkroom UI state
    let activeFilmFilter = '全部';
    let activeViewMode = 'masonry';
    let heroCandidates = [];
    let heroCursor = 0;
    let currentHeroItemIndex = -1;
    let toastTimer = 0;

    function showToast(message) {
        if (!toastEl || !message) return;
        toastEl.textContent = message;
        toastEl.classList.add('is-show');
        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => {
            toastEl.classList.remove('is-show');
        }, 1900);
    }

    const viewer = new GalleryViewer({
        dialog: modal,
        image: modalImage,
        photoWrap: modalPhotoWrap,
        ambientImage: modalAmbientImg,
        slideshowBar,
        closeButton,
        previousButton,
        nextButton,
        zoomButton,
        zoomLabel,
        playButton,
        playLabel,
        infoButton,
        counter: modalCounter,
        filmBadge: modalFilmBadge,
        dateTop: modalDateTop,
        dateLine: modalDateLine,
        barTitle: modalBarTitle,
        barMeta: modalBarMeta,
        filmstrip: modalFilmstrip,
        paletteSection: modalPaletteSection,
        paletteContainer: modalPalette,
        exifGrid,
        title: modalTitle,
        caption: modalCaption,
        loadStatus: modalLoadStatus,
        retryHdButton: modalRetryHd,
        hdPill: modalHdPill,
        hdPillText: modalHdPillText,
        originalLink: modalOriginalLink,
        exifInfo,
        stage: modalStage,
        onToast: showToast,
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

    function updateLayout({ force = false, preserveAnchor = false, useSavedAnchor = false } = {}) {
        const viewportWidth = Math.min(
            window.innerWidth || Infinity,
            document.documentElement.clientWidth || Infinity
        );
        const layout = getLayout(viewportWidth);
        imagesPerLoad = Math.min(layout.batchSize, connectionProfile.batchCap);
        const columnsChanged = layout.columns !== columnCount;
        columnCount = layout.columns;
        masonry.setColumnCount(columnCount);
        if (force || columnsChanged || imageRecords.length > 0) {
            masonry.layoutNow({ preserveAnchor, useSavedAnchor });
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

    /* Darkroom Hero */
    function computeHeroCandidates() {
        const featured = [];
        const photography = [];
        const all = [];
        imageUrls.forEach((item, index) => {
            all.push(index);
            if (item.featured) featured.push(index);
            if (!item.isClutter) photography.push(index);
        });
        if (featured.length > 0) {
            return featured.sort((a, b) => (
                imageUrls[a].featuredRank - imageUrls[b].featuredRank || a - b
            ));
        }
        if (photography.length > 0) return photography;
        return all;
    }

    function renderHeroByIndex(itemIndex) {
        const item = imageUrls[itemIndex];
        if (!item || !heroImg) return;
        currentHeroItemIndex = itemIndex;
        const label = item.title || '暗房精选瞬间';
        const kickerParts = ['精选封面', item.dateLabel, item.film].filter(Boolean);
        if (heroKickerText) {
            heroKickerText.textContent = kickerParts.join(' · ') || '暗房胶片馆 · 精选瞬间';
        }
        if (heroTitle) heroTitle.textContent = label;
        if (heroDesc) {
            heroDesc.textContent = item.caption
                || (item.city
                    ? `${item.city} · 按下快门的那一刻，光影在暗房里重新显影。`
                    : '每一帧胶片、每一次黄昏与蓝调时刻，都在暗房的安静光影里重新显影。');
        }

        if (heroExif) {
            const exifParts = [
                item.camera || item.exif?.Model,
                item.exif?.focal,
                item.exif?.aperture,
                item.exif?.shutter,
                item.exif?.iso ? `ISO ${item.exif.iso}` : '',
            ].filter(Boolean);
            if (exifParts.length > 0) {
                heroExif.hidden = false;
                heroExif.replaceChildren(...exifParts.map((part) => {
                    const span = document.createElement('span');
                    span.textContent = part;
                    return span;
                }));
            } else {
                heroExif.hidden = true;
            }
        }

        if (heroPalette) {
            heroPalette.replaceChildren(...(item.palette || []).map((hex) => {
                const dot = document.createElement('span');
                dot.className = 'swatch-dot';
                dot.style.background = hex;
                dot.title = hex;
                return dot;
            }));
        }

        if (heroMedia && item.lqip) {
            heroMedia.style.backgroundImage = `url("${item.lqip}")`;
            heroMedia.style.backgroundSize = 'cover';
            heroMedia.style.backgroundPosition = 'center 52%';
        }

        const heroSources = [...new Set(
            connectionProfile.saveData
                ? [item.thumbnail, item.display, item.original]
                : [item.display, item.original, item.thumbnail]
        ).values()].filter(Boolean);
        let heroAttempt = 0;

        heroImg.classList.remove('is-ready');
        heroImg.alt = item.alt || label;
        heroImg.onload = () => heroImg.classList.add('is-ready');
        heroImg.onerror = () => {
            heroAttempt += 1;
            if (heroAttempt < heroSources.length) {
                heroImg.src = heroSources[heroAttempt];
            }
        };
        if (heroSources.length > 0) {
            heroImg.src = heroSources[0];
        }
        if (heroImg.complete && heroImg.naturalWidth > 0) {
            heroImg.classList.add('is-ready');
        }

        if (btnOpenHero) btnOpenHero.disabled = false;
        if (btnHeroNext) btnHeroNext.disabled = heroCandidates.length <= 1;
    }

    function syncHeroCandidates() {
        heroCandidates = computeHeroCandidates();
        if (heroCandidates.length === 0) {
            currentHeroItemIndex = -1;
            if (btnOpenHero) btnOpenHero.disabled = true;
            if (btnHeroNext) btnHeroNext.disabled = true;
            return;
        }
        if (currentHeroItemIndex < 0 || !imageUrls[currentHeroItemIndex]) {
            heroCursor = 0;
            renderHeroByIndex(heroCandidates[0]);
        } else if (btnHeroNext) {
            btnHeroNext.disabled = heroCandidates.length <= 1;
        }
    }

    /* Film Stock Filter Shelf */
    function renderFilmShelf() {
        if (!filmTabsEl || !shelfMetaEl) return;
        const counts = new Map();
        imageUrls.forEach((item) => {
            if (item.film) {
                counts.set(item.film, (counts.get(item.film) || 0) + 1);
            }
        });

        const categories = [...counts.entries()]
            .sort((a, b) => {
                if (a[0] === '随手存') return 1;
                if (b[0] === '随手存') return -1;
                return b[1] - a[1];
            });

        if (!counts.has(activeFilmFilter) && activeFilmFilter !== '全部') {
            activeFilmFilter = '全部';
        }

        const tabs = [['全部', imageUrls.length], ...categories];
        const fragment = document.createDocumentFragment();
        tabs.forEach(([label, count]) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.role = 'tab';
            btn.className = `film-tab${label === activeFilmFilter ? ' is-active' : ''}`;
            btn.dataset.film = label;
            btn.setAttribute('aria-selected', String(label === activeFilmFilter));
            btn.append(document.createTextNode(label));
            const countEl = document.createElement('span');
            countEl.className = 'count tabular';
            countEl.textContent = `${count}${catalogNextCursor && label === '全部' ? '+' : ''}`;
            btn.appendChild(countEl);
            fragment.appendChild(btn);
        });
        filmTabsEl.replaceChildren(fragment);

        const visibleCount = activeFilmFilter === '全部'
            ? imageUrls.length
            : (counts.get(activeFilmFilter) || 0);
        const suffix = catalogNextCursor && activeFilmFilter === '全部' ? '+' : '';
        shelfMetaEl.textContent = categories.length > 0
            ? `${visibleCount}${suffix} 个瞬间 · ${activeFilmFilter === '全部' ? `${categories.length} 组胶卷与分类` : `${activeFilmFilter} 专卷`}`
            : `${visibleCount}${suffix} 个瞬间`;
    }

    function applyFilmFilter() {
        imageRecords.forEach((record) => {
            if (!record?.wrapper) return;
            const matches = activeFilmFilter === '全部'
                || record.item.film === activeFilmFilter;
            record.hiddenByFilter = !matches;
            record.wrapper.classList.toggle('is-filtered-out', !matches);
        });
        renderFilmShelf();
        masonry.layoutNow();
    }

    function setViewMode(mode) {
        activeViewMode = mode === 'contact' ? 'contact' : 'masonry';
        document.body.dataset.view = activeViewMode;
        document.querySelectorAll('.seg-btn[data-view]').forEach((btn) => {
            const isActive = btn.dataset.view === activeViewMode;
            btn.classList.toggle('is-active', isActive);
            btn.setAttribute('aria-selected', String(isActive));
        });
        masonry.setMode(activeViewMode);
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
            syncHeroCandidates();
            renderFilmShelf();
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
        const mediaBox = document.createElement('div');
        const image = document.createElement('img');
        const label = getGalleryItemLabel(item, index);
        const knownRatio = item.width > 0 && item.height > 0
            ? item.width / item.height
            : 1;
        const controller = new AbortController();
        const matchesFilter = activeFilmFilter === '全部' || item.film === activeFilmFilter;
        const record = {
            index,
            item,
            wrapper,
            image,
            status: 'loading',
            columnIndex: -1,
            hiddenByFilter: !matchesFilter,
            controller,
            generation,
        };

        wrapper.type = 'button';
        wrapper.className = `gallery-item is-loading${matchesFilter ? '' : ' is-filtered-out'}`;
        wrapper.disabled = true;
        wrapper.style.aspectRatio = String(knownRatio);
        wrapper.setAttribute('aria-label', `查看${label}`);
        if (item.palette?.length >= 2) {
            wrapper.style.background = `linear-gradient(155deg, ${item.palette[0]}, ${item.palette[2] || item.palette[1]})`;
        }

        // 35mm Contact Sheet sprocket header (shown in Contact Sheet mode)
        const sprockets = document.createElement('div');
        sprockets.className = 'card-sprockets tabular';
        sprockets.setAttribute('aria-hidden', 'true');
        const frameNo = document.createElement('span');
        frameNo.textContent = `${String(index + 1).padStart(2, '0')}A`;
        const holes = document.createElement('div');
        holes.className = 'sprocket-holes';
        for (let h = 0; h < 5; h += 1) {
            holes.appendChild(document.createElement('span'));
        }
        const filmCode = document.createElement('span');
        filmCode.textContent = item.film || '35MM';
        sprockets.append(frameNo, holes, filmCode);

        // Media box (optional LQIP emulsion layer + crisp photo + hover darkroom veil)
        mediaBox.className = 'card-media-box';

        if (item.lqip) {
            const lqipImg = document.createElement('img');
            lqipImg.className = 'card-lqip';
            lqipImg.src = item.lqip;
            lqipImg.alt = '';
            lqipImg.setAttribute('aria-hidden', 'true');
            mediaBox.appendChild(lqipImg);
        }

        image.className = 'card-photo';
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
        mediaBox.appendChild(image);

        // Desktop Masonry Hover Veil
        const veil = document.createElement('div');
        veil.className = 'card-hover-veil';
        veil.setAttribute('aria-hidden', 'true');
        const veilCopy = document.createElement('div');
        veilCopy.className = 'card-hover-copy';
        const veilTitle = document.createElement('div');
        veilTitle.className = 'card-hover-title';
        veilTitle.textContent = label;
        veilCopy.appendChild(veilTitle);
        const subText = [item.dateLabel, item.city].filter(Boolean).join(' · ');
        if (subText) {
            const veilSub = document.createElement('div');
            veilSub.className = 'card-hover-sub tabular';
            veilSub.textContent = subText;
            veilCopy.appendChild(veilSub);
        }
        veil.appendChild(veilCopy);
        if (item.film) {
            const tag = document.createElement('span');
            tag.className = 'card-film-tag';
            tag.textContent = item.film;
            veil.appendChild(tag);
        }
        mediaBox.appendChild(veil);

        // 35mm Contact Sheet Footer
        const sheetFoot = document.createElement('div');
        sheetFoot.className = 'card-sheet-foot';
        sheetFoot.setAttribute('aria-hidden', 'true');
        const sheetTop = document.createElement('div');
        sheetTop.className = 'sheet-foot-top';
        const sheetTitle = document.createElement('span');
        sheetTitle.className = 'sheet-title';
        sheetTitle.textContent = label;
        const sheetDate = document.createElement('span');
        sheetDate.className = 'sheet-date tabular';
        sheetDate.textContent = item.dateLabel ? item.dateLabel.slice(0, 10) : `#${String(index + 1).padStart(2, '0')}`;
        sheetTop.append(sheetTitle, sheetDate);
        sheetFoot.appendChild(sheetTop);
        const sheetMeta = document.createElement('div');
        sheetMeta.className = 'sheet-meta-line tabular';
        const exposureRecipe = [
            item.exif?.focal,
            item.exif?.aperture,
            item.exif?.shutter,
            item.exif?.iso ? `ISO ${item.exif.iso}` : '',
        ].filter(Boolean).join(' · ');
        sheetMeta.textContent = exposureRecipe
            || [item.city, item.camera || item.exif?.Model].filter(Boolean).join(' · ')
            || item.film
            || '暗房底片';
        sheetFoot.appendChild(sheetMeta);

        wrapper.append(sprockets, mediaBox, sheetFoot);
        wrapper.addEventListener('click', (event) => {
            const modality = event.detail === 0 ? 'keyboard' : 'pointer';
            viewer.open(index, wrapper, { inputModality: modality });
        });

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
            item.thumbnail || item.display || item.original,
            item.display,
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
                wrapper.classList.add('is-loaded');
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
        heroCandidates = [];
        currentHeroItemIndex = -1;
        activeFilmFilter = '全部';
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
        setLoadingCopy('正在显影照片…');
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
            syncHeroCandidates();
            renderFilmShelf();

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
        header?.classList.toggle('is-solid', currentScrollY > 96);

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
        masonry.rememberAnchor();
    }

    /* Darkroom Event Bindings */
    document.querySelectorAll('.seg-btn[data-view]').forEach((btn) => {
        btn.addEventListener('click', () => setViewMode(btn.dataset.view));
    });

    filmTabsEl?.addEventListener('click', (event) => {
        const tab = event.target.closest('.film-tab[data-film]');
        if (!tab) return;
        activeFilmFilter = tab.dataset.film;
        applyFilmFilter();
    });

    const openHero = () => {
        if (currentHeroItemIndex >= 0 && imageUrls[currentHeroItemIndex]) {
            viewer.open(currentHeroItemIndex, heroImg, { inputModality: 'pointer' });
        }
    };
    btnOpenHero?.addEventListener('click', openHero);
    heroMedia?.addEventListener('click', openHero);

    btnHeroNext?.addEventListener('click', () => {
        if (heroCandidates.length <= 1) return;
        heroCursor = (heroCursor + 1) % heroCandidates.length;
        renderHeroByIndex(heroCandidates[heroCursor]);
    });

    btnSerendipity?.addEventListener('click', () => {
        if (imageUrls.length === 0) return;
        const pool = heroCandidates.length > 0
            ? heroCandidates
            : imageUrls.map((_, i) => i);
        const pick = pool[Math.floor(Math.random() * pool.length)];
        viewer.open(pick, null, { inputModality: 'pointer' });
        showToast(`随机漫游 · ${getGalleryItemLabel(imageUrls[pick], pick)}`);
    });

    btnSlideshow?.addEventListener('click', () => {
        if (imageUrls.length === 0) return;
        const start = currentHeroItemIndex >= 0 ? currentHeroItemIndex : 0;
        viewer.open(start, null, { inputModality: 'pointer', autoPlay: true });
    });

    loadMoreButton.addEventListener('click', () => loadNextImages('manual'));
    retryButton?.addEventListener('click', loadGalleryData);

    function scheduleResizeLayout() {
        if (resizeFrame) {
            return;
        }
        autoLoadSuspended = true;
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = 0;
            galleryElement.style.removeProperty('margin-top');
            updateLayout({ preserveAnchor: true, useSavedAnchor: true });
            requestAnimationFrame(() => {
                autoLoadSuspended = false;
                masonry.rememberAnchor();
            });
        });
    }

    window.addEventListener('resize', scheduleResizeLayout, { passive: true });

    if ('ResizeObserver' in window) {
        let lastObservedWidth = Math.round(galleryElement.clientWidth);
        const galleryObserver = new ResizeObserver(() => {
            const nextWidth = Math.round(galleryElement.clientWidth);
            if (nextWidth > 0 && nextWidth !== lastObservedWidth) {
                lastObservedWidth = nextWidth;
                scheduleResizeLayout();
            }
        });
        galleryObserver.observe(galleryElement);
    }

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
