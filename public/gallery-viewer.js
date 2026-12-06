import {
    IMAGE_TIMEOUT_MS,
    ORIGINAL_IMAGE_TIMEOUT_MS,
    fetchJson,
    formatExifTimestamp,
    formatShutterSpeed,
    getGalleryItemId,
    getGalleryItemLabel,
    loadImageSource,
} from './gallery-data.js';

const FOCUSABLE_SELECTOR = [
    'a[href]',
    'area[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    'iframe',
    'object',
    'embed',
    'summary',
    '[contenteditable]:not([contenteditable="false"])',
    '[tabindex]',
].join(',');

const SLIDESHOW_INTERVAL_MS = 4500;

function formatAperture(value) {
    if (typeof value === 'string' && value.trim()) {
        return value.trim();
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
        return '';
    }
    const formatted = Number.isInteger(num) ? String(num) : num.toFixed(1).replace(/\.0$/, '');
    return `f/${formatted}`;
}

function formatFocalLength(data) {
    if (typeof data?.focal === 'string' && data.focal.trim()) {
        return data.focal.trim();
    }
    const eq35 = Number(data?.FocalLengthIn35mmFormat);
    if (Number.isFinite(eq35) && eq35 > 0) {
        return `${Math.round(eq35)}mm`;
    }
    const raw = Number(data?.FocalLength);
    if (Number.isFinite(raw) && raw > 0) {
        return `${Number(raw.toFixed(1))}mm`;
    }
    return '';
}

function formatExifSummary(data) {
    const aperture = formatAperture(data?.FNumber || data?.aperture) || 'N/A';
    const shutter = (typeof data?.shutter === 'string' && data.shutter.trim())
        || formatShutterSpeed(data?.ExposureTime)
        || 'N/A';
    const iso = data?.ISO || data?.iso || 'N/A';
    return `光圈 ${aperture} · 快门 ${shutter} · ISO ${iso}`;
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

function isReducedMotion() {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}

export class GalleryViewer {
    constructor({
        dialog,
        image,
        photoWrap,
        ambientImage,
        slideshowBar,
        closeButton,
        previousButton,
        nextButton,
        zoomButton,
        zoomLabel,
        playButton,
        playLabel,
        infoButton,
        counter,
        filmBadge,
        dateTop,
        dateLine,
        barTitle,
        barMeta,
        filmstrip,
        paletteSection,
        paletteContainer,
        exifGrid,
        title,
        caption,
        loadStatus,
        retryHdButton,
        hdPill,
        hdPillText,
        originalLink,
        exifInfo,
        stage,
        onToast,
        getPreviewSource,
        shouldPrefetch,
        hasMoreItems,
        requestMoreItems,
    }) {
        this.dialog = dialog;
        this.image = image;
        this.photoWrap = photoWrap;
        this.ambientImage = ambientImage;
        this.slideshowBar = slideshowBar;
        this.closeButton = closeButton;
        this.previousButton = previousButton;
        this.nextButton = nextButton;
        this.zoomButton = zoomButton;
        this.zoomLabel = zoomLabel;
        this.playButton = playButton;
        this.playLabel = playLabel;
        this.infoButton = infoButton;
        this.counter = counter;
        this.filmBadge = filmBadge;
        this.dateTop = dateTop;
        this.dateLine = dateLine;
        this.barTitle = barTitle;
        this.barMeta = barMeta;
        this.filmstrip = filmstrip;
        this.paletteSection = paletteSection;
        this.paletteContainer = paletteContainer;
        this.exifGrid = exifGrid;
        this.title = title;
        this.caption = caption;
        this.loadStatus = loadStatus;
        this.retryHdButton = retryHdButton;
        this.hdPill = hdPill;
        this.hdPillText = hdPillText;
        this.originalLink = originalLink;
        this.exifInfo = exifInfo;
        this.stage = stage;
        this.onToast = onToast;
        this.getPreviewSource = getPreviewSource;
        this.shouldPrefetch = shouldPrefetch;
        this.hasMoreItems = hasMoreItems;
        this.requestMoreItems = requestMoreItems;

        this.items = [];
        this.currentIndex = -1;
        this.active = false;
        this.requestId = 0;
        this.historyDepth = 0;
        this.closingFromHistory = false;
        this.focusBefore = null;
        this.mediaController = null;
        this.exifController = null;
        this.prefetchController = null;
        this.navigationPending = false;
        this.navigationRequestId = 0;
        this.fallbackHiddenSiblings = [];
        this.exifCache = new Map();

        // Darkroom interaction state
        this.zoom = 1;
        this.panX = 0;
        this.panY = 0;
        this.drawerOpen = true;
        this.pureMode = false;
        this.slideshowTimer = null;
        this.dragState = null;
        this.activeGhost = null;
        this.hdPillTimer = 0;
        this.currentLoadedTier = '';
        this.currentPreviewSource = '';

        this.boundPopState = (event) => this.handlePopState(event);
        this.bind();
    }

    notify(message) {
        if (typeof this.onToast === 'function' && message) {
            this.onToast(message);
        }
    }

    bind() {
        this.closeButton?.addEventListener('click', () => this.requestClose());
        this.previousButton?.addEventListener('click', () => {
            this.stopSlideshow();
            this.navigate(-1);
        });
        this.nextButton?.addEventListener('click', () => {
            this.stopSlideshow();
            this.navigate(1);
        });
        this.zoomButton?.addEventListener('click', () => this.toggleZoom());
        this.playButton?.addEventListener('click', () => this.toggleSlideshow());
        this.infoButton?.addEventListener('click', () => this.toggleDrawer());
        this.retryHdButton?.addEventListener('click', () => {
            if (!this.active || this.currentIndex < 0) return;
            const item = this.items[this.currentIndex];
            if (item) {
                this.retryHdButton.hidden = true;
                this.loadStatus.textContent = '正在重新加载高清画面…';
                this.loadOriginal(item, this.requestId, this.currentPreviewSource);
            }
        });

        this.dialog.addEventListener('click', (event) => {
            if (event.target === this.dialog) {
                this.requestClose();
            }
        });
        this.dialog.addEventListener('cancel', (event) => {
            event.preventDefault();
            this.requestClose();
        });
        this.dialog.addEventListener('close', () => {
            if (this.active) {
                this.hide();
            }
        });

        // Double-click zoom on photo
        this.image.addEventListener('dblclick', (event) => {
            if (!this.active) return;
            event.stopPropagation();
            this.toggleZoom();
        });

        // Mouse wheel zoom inside stage
        this.stage?.addEventListener('wheel', (event) => {
            if (!this.active) return;
            event.preventDefault();
            const step = -Math.sign(event.deltaY) * 0.22;
            const nextZoom = Math.max(1, Math.min(2.6, this.zoom + step));
            this.zoom = Math.abs(nextZoom - 1) < 0.06 ? 1 : nextZoom;
            if (this.zoom === 1) {
                this.panX = 0;
                this.panY = 0;
            }
            this.applyTransform();
        }, { passive: false });

        // Unified pointer drag: pan when zoomed; live swipe / downward dismiss when 1x;
        // also supports synthetic pointerdown->pointerup touch events without intermediate move.
        this.stage?.addEventListener('pointerdown', (event) => {
            if (!this.active) return;
            if (event.target instanceof Element && event.target.closest('button')) {
                return;
            }
            if (event.pointerType === 'mouse' && event.button !== 0) {
                return;
            }
            this.dragState = {
                id: event.pointerId,
                pointerType: event.pointerType,
                startX: event.clientX,
                startY: event.clientY,
                originPanX: this.panX,
                originPanY: this.panY,
                moved: false,
                mode: this.zoom > 1 ? 'pan' : null,
            };
        });

        this.stage?.addEventListener('pointermove', (event) => {
            if (!this.dragState || this.dragState.id !== event.pointerId) {
                return;
            }
            const dx = event.clientX - this.dragState.startX;
            const dy = event.clientY - this.dragState.startY;
            if (Math.hypot(dx, dy) > 6) {
                this.dragState.moved = true;
            }

            if (this.dragState.mode === 'pan') {
                this.panX = this.dragState.originPanX + dx;
                this.panY = this.dragState.originPanY + dy;
                this.applyTransform(true);
                return;
            }

            if (!this.dragState.mode && this.dragState.moved) {
                this.dragState.mode = Math.abs(dy) > Math.abs(dx) && dy > 0
                    ? 'dismiss'
                    : 'swipe';
            }

            if (!this.photoWrap || isReducedMotion()) {
                return;
            }

            if (this.dragState.mode === 'dismiss') {
                const clampedY = Math.max(0, dy);
                const scale = Math.max(0.76, 1 - clampedY / 720);
                this.photoWrap.style.transform = `translate3d(0, ${clampedY}px, 0) scale(${scale})`;
                this.dialog.style.background = `rgba(6, 6, 5, ${Math.max(0.28, 1 - clampedY / 420)})`;
            } else if (this.dragState.mode === 'swipe') {
                this.photoWrap.style.transform = `translate3d(${dx * 0.85}px, 0, 0)`;
            }
        });

        const finishPointer = (event, cancelled = false) => {
            if (!this.dragState || this.dragState.id !== event.pointerId) {
                return;
            }
            const state = this.dragState;
            this.dragState = null;

            const deltaX = event.clientX - state.startX;
            const deltaY = event.clientY - state.startY;

            if (state.mode === 'pan') {
                this.applyTransform(false);
                return;
            }

            if (this.photoWrap) {
                this.photoWrap.style.transition = isReducedMotion()
                    ? ''
                    : 'transform 220ms cubic-bezier(0.16, 1, 0.3, 1)';
                this.photoWrap.style.transform = '';
                this.dialog.style.background = '';
                window.setTimeout(() => {
                    if (this.photoWrap) {
                        this.photoWrap.style.transition = '';
                    }
                }, 230);
            }

            if (cancelled) {
                return;
            }

            if (state.mode === 'dismiss' && deltaY > 105) {
                this.requestClose();
                return;
            }

            const isHorizontalSwipe = Math.abs(deltaX) >= 48
                && Math.abs(deltaX) > Math.abs(deltaY) * 1.2;
            if (isHorizontalSwipe && (state.pointerType !== 'mouse' || state.mode === 'swipe')) {
                this.stopSlideshow();
                this.navigate(deltaX < 0 ? 1 : -1);
            }
        };

        this.stage?.addEventListener('pointerup', (event) => finishPointer(event, false));
        this.stage?.addEventListener('pointercancel', (event) => finishPointer(event, true));

        document.addEventListener('keydown', (event) => this.handleKeydown(event));
        window.addEventListener('popstate', this.boundPopState);
    }

    setItems(items) {
        this.items = items;
        if (this.active && this.currentIndex >= items.length) {
            this.hide();
        } else if (this.active) {
            this.updatePosition();
            this.renderFilmstrip();
        }
    }

    openFromLocation() {
        const id = new URL(window.location.href).searchParams.get('photo');
        if (!id) {
            return false;
        }
        const index = this.findIndexById(id);
        if (index < 0) {
            return false;
        }
        this.historyDepth = Number(history.state?.galleryDepth) || 0;
        this.show(index, { historyMode: 'none', inputModality: 'keyboard' });
        return true;
    }

    open(index, focusSource, { inputModality = 'pointer', autoPlay = false } = {}) {
        if (!this.active) {
            this.focusBefore = focusSource || document.activeElement;
        }
        this.show(index, {
            historyMode: 'push',
            sourceEl: focusSource,
            inputModality,
        });
        if (autoPlay) {
            this.startSlideshow();
        }
    }

    findIndexById(id) {
        return this.items.findIndex((item, index) => (
            getGalleryItemId(item, index) === id
        ));
    }

    writeHistory(item, index, mode) {
        if (mode === 'none') {
            return;
        }
        const url = new URL(window.location.href);
        url.searchParams.set('photo', getGalleryItemId(item, index));
        const currentDepth = Number(history.state?.galleryDepth) || 0;
        const nextDepth = mode === 'push' ? currentDepth + 1 : currentDepth;
        const state = {
            ...history.state,
            galleryDepth: nextDepth,
            galleryPhoto: getGalleryItemId(item, index),
        };
        history[mode === 'push' ? 'pushState' : 'replaceState'](
            state,
            '',
            url
        );
        this.historyDepth = nextDepth;
    }

    cleanupFlipGhost() {
        if (this.activeGhost) {
            this.activeGhost.remove();
            this.activeGhost = null;
        }
        if (this.photoWrap) {
            this.photoWrap.style.opacity = '1';
        }
    }

    runFlipTransition(sourceEl, previewSource) {
        this.cleanupFlipGhost();
        if (!sourceEl || !previewSource || isReducedMotion() || !this.photoWrap) {
            this.dialog.classList.add('is-ambient-ready');
            return;
        }
        const sourceImg = sourceEl.matches?.('img')
            ? sourceEl
            : sourceEl.querySelector?.('img.card-photo, img');
        const from = (sourceImg || sourceEl).getBoundingClientRect?.();
        if (!from || from.width < 20 || from.height < 20) {
            this.dialog.classList.add('is-ambient-ready');
            return;
        }

        this.photoWrap.style.opacity = '0';
        requestAnimationFrame(() => {
            const box = this.image.getBoundingClientRect();
            if (!this.active || box.width < 20 || box.height < 20) {
                this.cleanupFlipGhost();
                this.dialog.classList.add('is-ambient-ready');
                return;
            }
            const item = this.items[this.currentIndex];
            const ratio = (item?.width > 0 && item?.height > 0)
                ? item.width / item.height
                : (from.width / from.height);
            const boxRatio = box.width / box.height;
            const targetW = ratio > boxRatio ? box.width : box.height * ratio;
            const targetH = ratio > boxRatio ? box.width / ratio : box.height;
            const targetLeft = box.left + (box.width - targetW) / 2;
            const targetTop = box.top + (box.height - targetH) / 2;

            const ghost = document.createElement('img');
            ghost.src = previewSource;
            ghost.alt = '';
            ghost.className = 'flip-ghost';
            ghost.style.left = `${from.left}px`;
            ghost.style.top = `${from.top}px`;
            ghost.style.width = `${from.width}px`;
            ghost.style.height = `${from.height}px`;
            document.body.appendChild(ghost);
            this.activeGhost = ghost;
            void ghost.offsetWidth;

            ghost.style.left = `${targetLeft}px`;
            ghost.style.top = `${targetTop}px`;
            ghost.style.width = `${targetW}px`;
            ghost.style.height = `${targetH}px`;
            ghost.style.borderRadius = '2px';
            this.dialog.classList.add('is-ambient-ready');

            window.setTimeout(() => {
                if (this.activeGhost === ghost) {
                    this.cleanupFlipGhost();
                }
            }, 300);
        });
    }

    show(index, { historyMode = 'push', sourceEl = null, inputModality = 'pointer' } = {}) {
        if (index < 0 || index >= this.items.length) {
            return;
        }
        const wasActive = this.active;
        const direction = this.currentIndex >= 0 && index < this.currentIndex
            ? 'previous'
            : 'next';
        this.currentIndex = index;
        this.active = true;
        const item = this.items[index];
        this.writeHistory(item, index, historyMode);
        this.showDialog(inputModality);
        const previewSource = this.renderItem(item, index, direction, !wasActive && Boolean(sourceEl));
        this.renderFilmstrip();

        if (!wasActive) {
            this.runFlipTransition(sourceEl, previewSource);
        } else {
            this.cleanupFlipGhost();
            this.dialog.classList.add('is-ambient-ready');
        }
    }

    showDialog(inputModality = 'pointer') {
        const wasOpen = this.dialog.open || this.dialog.hasAttribute('open');
        this.dialog.dataset.inputModality = inputModality;
        this.dialog.classList.toggle('has-drawer', this.drawerOpen);
        this.infoButton?.classList.toggle('is-active', this.drawerOpen);
        this.infoButton?.setAttribute('aria-pressed', String(this.drawerOpen));

        if (typeof this.dialog.showModal === 'function') {
            if (!this.dialog.open) {
                this.dialog.showModal();
            }
        } else if (!this.dialog.hasAttribute('open')) {
            this.fallbackHiddenSiblings = Array.from(document.body.children)
                .filter((element) => element !== this.dialog)
                .map((element) => ({
                    element,
                    ariaHidden: element.getAttribute('aria-hidden'),
                    inert: element.getAttribute('inert'),
                }));
            this.fallbackHiddenSiblings.forEach(({ element }) => {
                element.setAttribute('aria-hidden', 'true');
                element.setAttribute('inert', '');
            });
            this.dialog.setAttribute('open', '');
            this.dialog.style.display = 'block';
        }
        this.dialog.setAttribute('aria-hidden', 'false');
        document.body.classList.add('no-scroll');
        if (!wasOpen) {
            this.closeButton?.focus({ preventScroll: true });
        }
    }

    resetZoom() {
        this.zoom = 1;
        this.panX = 0;
        this.panY = 0;
        this.applyTransform(false);
    }

    toggleZoom() {
        if (this.zoom > 1) {
            this.resetZoom();
        } else {
            this.zoom = 2.15;
            this.panX = 0;
            this.panY = 0;
            this.applyTransform(false);
            this.upgradeToFullOriginalIfNeeded();
        }
    }

    scheduleHdPill(text = '正在显影高清画面…') {
        this.hideHdPill();
        if (!this.hdPill) return;
        this.hdPillTimer = window.setTimeout(() => {
            this.hdPillTimer = 0;
            if (!this.active || !this.hdPill) return;
            if (this.hdPillText) this.hdPillText.textContent = text;
            this.hdPill.hidden = false;
        }, 240);
    }

    hideHdPill() {
        if (this.hdPillTimer) {
            window.clearTimeout(this.hdPillTimer);
            this.hdPillTimer = 0;
        }
        if (this.hdPill) {
            this.hdPill.hidden = true;
        }
    }

    upgradeToFullOriginalIfNeeded() {
        if (!this.active || this.currentIndex < 0 || this.currentLoadedTier === 'original') {
            return;
        }
        const item = this.items[this.currentIndex];
        if (!item?.original || item.original === this.image.src) {
            return;
        }
        const needsOriginal = item.width > 2048 || item.height > 2048;
        if (!needsOriginal) {
            return;
        }
        const requestId = this.requestId;
        this.mediaController?.abort();
        const controller = new AbortController();
        this.mediaController = controller;
        const preloader = new Image();
        preloader.decoding = 'async';
        this.scheduleHdPill('正在加载全像素原图…');
        loadImageSource(preloader, item.original, {
            signal: controller.signal,
            timeoutMs: ORIGINAL_IMAGE_TIMEOUT_MS,
        })
            .then(() => preloader.decode().catch(() => {}))
            .then(() => {
                if (requestId !== this.requestId || !this.active) return;
                this.image.src = item.original;
                this.currentLoadedTier = 'original';
                this.hideHdPill();
            })
            .catch(() => {
                if (requestId === this.requestId) {
                    this.hideHdPill();
                }
            })
            .finally(() => {
                if (this.mediaController === controller) {
                    this.mediaController = null;
                }
            });
    }

    applyTransform(instant = false) {
        this.image.classList.toggle('is-dragging', instant);
        this.image.classList.toggle('is-zoomed', this.zoom > 1);
        this.image.style.transform = this.zoom > 1 || this.panX !== 0 || this.panY !== 0
            ? `translate3d(${this.panX}px, ${this.panY}px, 0) scale(${this.zoom})`
            : '';
        if (this.zoomLabel) {
            this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
        }
    }

    toggleDrawer() {
        this.drawerOpen = !this.drawerOpen;
        this.dialog.classList.toggle('has-drawer', this.drawerOpen);
        this.infoButton?.classList.toggle('is-active', this.drawerOpen);
        this.infoButton?.setAttribute('aria-pressed', String(this.drawerOpen));
    }

    togglePureMode() {
        this.pureMode = !this.pureMode;
        this.dialog.classList.toggle('is-pure', this.pureMode);
        this.notify(this.pureMode ? '已进入纯净暗房（按 H 恢复）' : '已恢复暗房界面');
    }

    animateSlideshowBar() {
        if (!this.slideshowBar) return;
        this.slideshowBar.style.transition = 'none';
        this.slideshowBar.style.width = '0%';
        void this.slideshowBar.offsetWidth;
        if (!isReducedMotion()) {
            this.slideshowBar.style.transition = `width ${SLIDESHOW_INTERVAL_MS}ms linear`;
            this.slideshowBar.style.width = '100%';
        }
    }

    startSlideshow() {
        if (this.slideshowTimer) return;
        this.playButton?.classList.add('is-active');
        this.playButton?.setAttribute('aria-pressed', 'true');
        if (this.playLabel) this.playLabel.textContent = '暂停';
        this.animateSlideshowBar();
        this.slideshowTimer = window.setInterval(() => {
            if (!this.active) {
                this.stopSlideshow();
                return;
            }
            if (this.currentIndex < this.items.length - 1 || this.hasMoreItems?.()) {
                this.navigate(1);
            } else {
                this.show(0, { historyMode: 'replace' });
            }
            this.animateSlideshowBar();
        }, SLIDESHOW_INTERVAL_MS);
    }

    stopSlideshow() {
        if (this.slideshowTimer) {
            window.clearInterval(this.slideshowTimer);
            this.slideshowTimer = null;
        }
        this.playButton?.classList.remove('is-active');
        this.playButton?.setAttribute('aria-pressed', 'false');
        if (this.playLabel) this.playLabel.textContent = '放映';
        if (this.slideshowBar) {
            this.slideshowBar.style.transition = 'none';
            this.slideshowBar.style.width = '0%';
        }
    }

    toggleSlideshow() {
        if (this.slideshowTimer) {
            this.stopSlideshow();
        } else {
            this.startSlideshow();
        }
    }

    renderPalette(colors) {
        if (!this.paletteSection || !this.paletteContainer) return;
        if (!Array.isArray(colors) || colors.length === 0) {
            this.paletteSection.hidden = true;
            this.paletteContainer.replaceChildren();
            return;
        }
        this.paletteSection.hidden = false;
        this.paletteContainer.replaceChildren(...colors.slice(0, 5).map((hex) => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.tabIndex = -1;
            chip.className = 'palette-chip';
            chip.style.background = hex;
            chip.title = `复制色值 ${hex}`;
            chip.setAttribute('aria-label', `复制色值 ${hex}`);
            chip.addEventListener('click', () => {
                navigator.clipboard?.writeText(hex).catch(() => {});
                this.notify(`已复制色彩 ${hex}`);
            });
            return chip;
        }));
    }

    renderExifCards(item, exifData) {
        if (!this.exifGrid) return;
        const cells = [];
        const camera = exifData?.Model || item.camera || '';
        const film = item.film || '';
        const focal = formatFocalLength(exifData);
        const aperture = formatAperture(exifData?.FNumber || exifData?.aperture);
        const shutter = (typeof exifData?.shutter === 'string' && exifData.shutter.trim())
            || formatShutterSpeed(exifData?.ExposureTime);
        const iso = exifData?.ISO || exifData?.iso || '';

        if (camera) cells.push(['相机', camera]);
        if (film) cells.push(['胶片 / 分类', film]);
        if (focal) cells.push(['等效焦距', focal]);
        if (aperture) cells.push(['光圈', aperture]);
        if (shutter) cells.push(['快门', shutter]);
        if (iso) cells.push(['感光度', `ISO ${iso}`]);

        this.exifGrid.replaceChildren(...cells.map(([k, v]) => {
            const box = document.createElement('div');
            box.className = 'exif-cell';
            const kEl = document.createElement('div');
            kEl.className = 'exif-k';
            kEl.textContent = k;
            const vEl = document.createElement('div');
            vEl.className = 'exif-v tabular';
            vEl.textContent = v;
            box.append(kEl, vEl);
            return box;
        }));

        const capturedDate = formatExifTimestamp(exifData?.DateTimeOriginal) || item.dateLabel;
        if (capturedDate) {
            const lineText = [capturedDate, item.city].filter(Boolean).join(' · ');
            if (this.dateLine) {
                this.dateLine.textContent = lineText;
                this.dateLine.hidden = false;
            }
            if (this.dateTop) {
                this.dateTop.textContent = capturedDate;
                this.dateTop.hidden = false;
            }
        }

        if (cells.length > 0) {
            this.exifInfo.textContent = '';
        } else {
            this.exifInfo.textContent = formatExifSummary(exifData);
        }
    }

    renderFilmstrip() {
        if (!this.filmstrip) return;
        const start = Math.max(0, this.currentIndex - 14);
        const end = Math.min(this.items.length, start + 30);
        const fragment = document.createDocumentFragment();

        for (let i = start; i < end; i += 1) {
            const item = this.items[i];
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.tabIndex = -1;
            btn.className = `strip-thumb${i === this.currentIndex ? ' is-active' : ''}`;
            btn.setAttribute('aria-label', getGalleryItemLabel(item, i));
            const thumbImg = document.createElement('img');
            thumbImg.src = this.getPreviewSource(i) || item.thumbnail || item.original;
            thumbImg.alt = '';
            thumbImg.loading = 'lazy';
            thumbImg.decoding = 'async';
            btn.appendChild(thumbImg);
            btn.addEventListener('click', () => {
                this.stopSlideshow();
                this.show(i, { historyMode: 'push' });
            });
            fragment.appendChild(btn);
        }

        this.filmstrip.replaceChildren(fragment);
        const activeThumb = this.filmstrip.querySelector('.strip-thumb.is-active');
        activeThumb?.scrollIntoView?.({
            behavior: isReducedMotion() ? 'auto' : 'smooth',
            inline: 'center',
            block: 'nearest',
        });
    }

    renderItem(item, index, direction, skipSlideAnimation = false) {
        const requestId = this.requestId + 1;
        this.requestId = requestId;
        this.abortRequests();
        this.resetZoom();

        const label = getGalleryItemLabel(item, index);
        const previewSource = this.getPreviewSource(index) || item.thumbnail;
        this.title.textContent = label;
        this.updatePosition();

        if (this.filmBadge) {
            this.filmBadge.textContent = item.film || '';
            this.filmBadge.hidden = !item.film;
        }

        const dateLineText = [item.dateLabel, item.city].filter(Boolean).join(' · ');
        if (this.dateLine) {
            this.dateLine.textContent = dateLineText;
            this.dateLine.hidden = !dateLineText;
        }
        if (this.dateTop) {
            this.dateTop.textContent = item.dateLabel || '';
            this.dateTop.hidden = !item.dateLabel;
        }

        const fallbackMeta = item.series || (!item.dateLabel ? item.year : '');
        const captionText = item.caption || fallbackMeta;
        this.caption.textContent = captionText;
        this.caption.hidden = !captionText;

        if (this.originalLink) {
            if (item.original) {
                this.originalLink.href = item.original;
                this.originalLink.textContent = item.width > 0 && item.height > 0
                    ? `查看原始底片 · ${item.width}×${item.height}`
                    : '查看原始底片';
                this.originalLink.hidden = false;
            } else {
                this.originalLink.hidden = true;
            }
        }
        if (this.retryHdButton) {
            this.retryHdButton.hidden = true;
        }

        if (this.barTitle) this.barTitle.textContent = label;
        if (this.barMeta) {
            this.barMeta.textContent = [item.city, item.film, item.dateLabel]
                .filter(Boolean)
                .join(' · ');
        }

        this.renderPalette(item.palette);

        this.image.alt = item.alt || label;
        if (item.width > 0 && item.height > 0) {
            this.image.width = item.width;
            this.image.height = item.height;
        } else {
            this.image.removeAttribute('width');
            this.image.removeAttribute('height');
        }
        this.image.classList.remove(
            'has-error',
            'is-entering-next',
            'is-entering-previous'
        );
        this.image.removeAttribute('srcset');
        this.image.style.visibility = previewSource ? 'visible' : 'hidden';
        if (previewSource) {
            this.image.src = previewSource;
            if (this.ambientImage) {
                this.ambientImage.src = previewSource;
            }
        } else {
            this.image.removeAttribute('src');
        }

        if (!skipSlideAnimation) {
            void this.image.offsetWidth;
            this.image.classList.add(`is-entering-${direction}`);
            this.image.addEventListener('animationend', () => {
                this.image.classList.remove(
                    'is-entering-next',
                    'is-entering-previous'
                );
            }, { once: true });
        }

        this.currentPreviewSource = previewSource || '';
        const primaryTarget = item.display || item.original;
        this.currentLoadedTier = previewSource === item.original
            ? 'original'
            : (previewSource && previewSource === item.display ? 'display' : 'preview');
        this.loadStatus.textContent = previewSource === primaryTarget ? '' : '正在显影高清画面…';
        this.loadOriginal(item, requestId, previewSource);
        this.loadExif(item, requestId);
        return previewSource;
    }

    updatePosition() {
        if (this.currentIndex < 0 || this.currentIndex >= this.items.length) {
            return;
        }
        const hasMore = this.hasMoreItems?.() === true;
        this.counter.textContent = `${
            String(this.currentIndex + 1).padStart(2, '0')
        } / ${String(this.items.length).padStart(2, '0')}${hasMore ? '+' : ''}`;
        this.previousButton.disabled = this.currentIndex === 0;
        this.nextButton.disabled = this.navigationPending || (
            this.currentIndex === this.items.length - 1 && !hasMore
        );
    }

    async loadOriginal(item, requestId, previewSource) {
        const candidates = [];
        if (item.display && item.display !== previewSource) {
            candidates.push({
                url: item.display,
                timeoutMs: IMAGE_TIMEOUT_MS,
                tier: 'display',
            });
        }
        if (item.original && item.original !== previewSource && item.original !== item.display) {
            candidates.push({
                url: item.original,
                timeoutMs: ORIGINAL_IMAGE_TIMEOUT_MS,
                tier: 'original',
            });
        }

        if (candidates.length === 0) {
            this.hideHdPill();
            this.loadStatus.textContent = '';
            this.prefetchAdjacent();
            return;
        }

        const controller = new AbortController();
        this.mediaController = controller;
        this.scheduleHdPill('正在显影高清画面…');

        try {
            let lastError = null;
            for (const candidate of candidates) {
                const preloader = new Image();
                preloader.decoding = 'async';
                preloader.fetchPriority = 'high';
                try {
                    await loadImageSource(preloader, candidate.url, {
                        signal: controller.signal,
                        timeoutMs: candidate.timeoutMs,
                    });
                    try {
                        await preloader.decode();
                    } catch {
                        // Load event already confirms image is displayable.
                    }
                    if (requestId !== this.requestId || !this.active) {
                        return;
                    }
                    this.image.src = candidate.url;
                    this.image.style.visibility = 'visible';
                    this.currentLoadedTier = candidate.tier;
                    if (this.ambientImage) {
                        this.ambientImage.src = candidate.url;
                    }
                    this.hideHdPill();
                    if (this.retryHdButton) {
                        this.retryHdButton.hidden = true;
                    }
                    this.loadStatus.textContent = '';
                    this.prefetchAdjacent();
                    return;
                } catch (error) {
                    if (error.name === 'AbortError' || requestId !== this.requestId) {
                        return;
                    }
                    lastError = error;
                }
            }

            if (requestId !== this.requestId || !this.active) {
                return;
            }
            this.hideHdPill();
            this.image.classList.toggle('has-error', !previewSource);
            this.loadStatus.textContent = previewSource
                ? '高清画面暂时无法加载，当前显示卡片预览。'
                : '照片暂时无法加载。';
            if (this.retryHdButton) {
                this.retryHdButton.hidden = false;
            }
            if (lastError) {
                console.warn('Viewer HD load failed:', lastError.message);
            }
        } finally {
            if (this.mediaController === controller) {
                this.mediaController = null;
            }
        }
    }

    async loadExif(item, requestId) {
        if (item.exif) {
            this.renderExifCards(item, item.exif);
            return;
        }

        const key = getExifKey(item);
        if (!key) {
            this.exifGrid?.replaceChildren();
            this.exifInfo.textContent = '这张照片没有可展示的拍摄信息。';
            return;
        }

        if (this.exifCache.has(key)) {
            this.renderExifCards(item, this.exifCache.get(key));
            return;
        }

        this.exifGrid?.replaceChildren();
        this.exifInfo.textContent = '正在读取拍摄信息…';

        const controller = new AbortController();
        this.exifController = controller;
        try {
            const data = await fetchJson(`/exif/${encodeURIComponent(key)}`, {
                signal: controller.signal,
            });
            this.exifCache.set(key, data);
            if (requestId === this.requestId && this.active) {
                this.renderExifCards(item, data);
            }
        } catch (error) {
            if (error.name !== 'AbortError' && requestId === this.requestId) {
                this.exifGrid?.replaceChildren();
                this.exifInfo.textContent = '拍摄信息暂时无法读取。';
            }
        } finally {
            if (this.exifController === controller) {
                this.exifController = null;
            }
        }
    }

    prefetchAdjacent() {
        this.prefetchController?.abort();
        if (!this.shouldPrefetch()) {
            return;
        }
        const controller = new AbortController();
        this.prefetchController = controller;
        [this.currentIndex - 1, this.currentIndex + 1]
            .filter((index) => index >= 0 && index < this.items.length)
            .forEach((index) => {
                const targetItem = this.items[index];
                const source = targetItem.display || targetItem.original;
                if (!source) return;
                const preloader = new Image();
                preloader.decoding = 'async';
                loadImageSource(preloader, source, {
                    signal: controller.signal,
                }).catch(() => {});
            });
    }

    navigate(delta) {
        if (!this.active || this.navigationPending) {
            return;
        }
        const nextIndex = this.currentIndex + delta;
        if (
            delta > 0
            && nextIndex >= this.items.length
            && this.hasMoreItems?.() === true
        ) {
            void this.loadMoreAndNavigate();
            return;
        }
        if (nextIndex < 0 || nextIndex >= this.items.length) {
            return;
        }
        this.show(nextIndex, { historyMode: 'push' });
    }

    async loadMoreAndNavigate() {
        if (this.navigationPending || typeof this.requestMoreItems !== 'function') {
            return;
        }
        const originIndex = this.currentIndex;
        const navigationRequestId = this.navigationRequestId + 1;
        this.navigationRequestId = navigationRequestId;
        this.navigationPending = true;
        this.nextButton.setAttribute('aria-busy', 'true');
        this.updatePosition();

        try {
            const addedItems = await this.requestMoreItems();
            if (
                navigationRequestId === this.navigationRequestId
                && this.active
                && this.currentIndex === originIndex
                && originIndex + 1 < this.items.length
            ) {
                this.show(originIndex + 1, { historyMode: 'push' });
            } else if (
                navigationRequestId === this.navigationRequestId
                && this.active
                && this.currentIndex === originIndex
                && addedItems === 0
                && this.hasMoreItems?.() === true
            ) {
                this.loadStatus.textContent = '目录仍在读取，请再次尝试。';
            }
        } catch (error) {
            if (navigationRequestId !== this.navigationRequestId) {
                return;
            }
            console.error('Error extending viewer navigation:', error);
            if (this.active && this.currentIndex === originIndex) {
                this.loadStatus.textContent = '下一页暂时无法读取，请重试。';
            }
        } finally {
            if (navigationRequestId === this.navigationRequestId) {
                this.navigationPending = false;
                this.nextButton.removeAttribute('aria-busy');
                this.updatePosition();
            }
        }
    }

    cancelPendingNavigation() {
        this.navigationRequestId += 1;
        this.navigationPending = false;
        this.nextButton.removeAttribute('aria-busy');
        if (this.active) {
            this.updatePosition();
        }
    }

    getFocusableElements() {
        return Array.from(this.dialog.querySelectorAll(FOCUSABLE_SELECTOR))
            .filter((element) => (
                element instanceof HTMLElement
                && element.tabIndex >= 0
                && !element.hidden
                && element.getAttribute('aria-hidden') !== 'true'
                && !element.closest('[hidden], [inert]')
                && element.getClientRects().length > 0
                && getComputedStyle(element).visibility !== 'hidden'
            ));
    }

    trapFocus(event) {
        this.dialog.dataset.inputModality = 'keyboard';
        const focusableElements = this.getFocusableElements();
        if (focusableElements.length === 0) {
            event.preventDefault();
            this.closeButton?.focus({ preventScroll: true });
            return;
        }

        const firstElement = focusableElements[0];
        const lastElement = focusableElements[focusableElements.length - 1];
        const activeIndex = focusableElements.indexOf(document.activeElement);

        if (activeIndex < 0) {
            event.preventDefault();
            (event.shiftKey ? lastElement : firstElement)
                .focus({ preventScroll: true });
        } else if (event.shiftKey && activeIndex === 0) {
            event.preventDefault();
            lastElement.focus({ preventScroll: true });
        } else if (!event.shiftKey && activeIndex === focusableElements.length - 1) {
            event.preventDefault();
            firstElement.focus({ preventScroll: true });
        }
    }

    handleKeydown(event) {
        if (!this.active) {
            return;
        }
        if (event.key === 'Tab') {
            this.trapFocus(event);
            return;
        }
        if (event.key === 'ArrowLeft') {
            event.preventDefault();
            this.stopSlideshow();
            this.navigate(-1);
        } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            this.stopSlideshow();
            this.navigate(1);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            this.requestClose();
        } else if (event.key === 'i' || event.key === 'I') {
            event.preventDefault();
            this.toggleDrawer();
        } else if (event.key === 'h' || event.key === 'H') {
            event.preventDefault();
            this.togglePureMode();
        } else if (event.key === ' ') {
            event.preventDefault();
            this.toggleSlideshow();
        } else if (event.key === '+' || event.key === '=') {
            event.preventDefault();
            this.zoom = Math.min(2.6, this.zoom + 0.35);
            this.applyTransform();
        } else if (event.key === '-') {
            event.preventDefault();
            this.zoom = Math.max(1, this.zoom - 0.35);
            if (this.zoom === 1) { this.panX = 0; this.panY = 0; }
            this.applyTransform();
        } else if (event.key === '0') {
            event.preventDefault();
            this.resetZoom();
        }
    }

    requestClose() {
        if (!this.active || this.closingFromHistory) {
            return;
        }
        this.stopSlideshow();
        if (this.historyDepth > 0) {
            this.closingFromHistory = true;
            history.go(-this.historyDepth);
            return;
        }
        const url = new URL(window.location.href);
        url.searchParams.delete('photo');
        history.replaceState(
            { ...history.state, galleryDepth: 0, galleryPhoto: null },
            '',
            url
        );
        this.hide();
    }

    handlePopState(event) {
        this.cancelPendingNavigation();
        this.stopSlideshow();
        const url = new URL(window.location.href);
        const id = url.searchParams.get('photo');
        this.historyDepth = Number(event.state?.galleryDepth) || 0;
        if (this.closingFromHistory) {
            this.closingFromHistory = false;
            url.searchParams.delete('photo');
            history.replaceState(
                { ...event.state, galleryDepth: 0, galleryPhoto: null },
                '',
                url
            );
            this.hide();
            return;
        }
        if (!id) {
            this.hide();
            return;
        }
        const index = this.findIndexById(id);
        if (index >= 0) {
            this.show(index, { historyMode: 'none' });
        }
    }

    abortRequests() {
        this.hideHdPill();
        this.mediaController?.abort();
        this.exifController?.abort();
        this.prefetchController?.abort();
        this.mediaController = null;
        this.exifController = null;
        this.prefetchController = null;
    }

    hide() {
        if (!this.active && !this.dialog.open && !this.dialog.hasAttribute('open')) {
            return;
        }
        this.active = false;
        this.currentIndex = -1;
        this.closingFromHistory = false;
        this.pureMode = false;
        this.dragState = null;
        this.cleanupFlipGhost();
        this.stopSlideshow();
        this.cancelPendingNavigation();
        this.requestId += 1;
        this.abortRequests();
        this.resetZoom();
        this.dialog.classList.remove('is-pure', 'is-ambient-ready');
        this.dialog.style.background = '';
        this.image.removeAttribute('src');
        this.image.className = 'modal-content';
        this.image.style.visibility = 'hidden';
        this.image.alt = '';
        if (this.ambientImage) this.ambientImage.removeAttribute('src');
        this.hideHdPill();
        if (this.retryHdButton) this.retryHdButton.hidden = true;
        if (this.originalLink) this.originalLink.hidden = true;
        this.currentLoadedTier = '';
        this.currentPreviewSource = '';
        this.loadStatus.textContent = '';
        this.exifInfo.textContent = '';
        this.exifGrid?.replaceChildren();
        this.fallbackHiddenSiblings.forEach(({ element, ariaHidden, inert }) => {
            if (ariaHidden === null) {
                element.removeAttribute('aria-hidden');
            } else {
                element.setAttribute('aria-hidden', ariaHidden);
            }
            if (inert === null) {
                element.removeAttribute('inert');
            } else {
                element.setAttribute('inert', inert);
            }
        });
        this.fallbackHiddenSiblings = [];
        this.dialog.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('no-scroll');

        if (typeof this.dialog.close === 'function' && this.dialog.open) {
            this.dialog.close();
        } else {
            this.dialog.removeAttribute('open');
            this.dialog.style.display = 'none';
        }

        const target = this.focusBefore;
        this.focusBefore = null;
        if (target?.isConnected && typeof target.focus === 'function') {
            requestAnimationFrame(() => target.focus({ preventScroll: true }));
        }
    }
}
