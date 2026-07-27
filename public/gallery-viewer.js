import {
    fetchJson,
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

function formatExif(data) {
    const aperture = data.FNumber ? `f/${data.FNumber}` : 'N/A';
    const exposure = Number(data.ExposureTime);
    const shutter = exposure > 0
        ? (exposure < 1 ? `1/${Math.round(1 / exposure)}s` : `${exposure}s`)
        : 'N/A';
    const iso = data.ISO || 'N/A';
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

export class GalleryViewer {
    constructor({
        dialog,
        image,
        closeButton,
        previousButton,
        nextButton,
        counter,
        title,
        caption,
        loadStatus,
        exifInfo,
        stage,
        getPreviewSource,
        shouldPrefetch,
        hasMoreItems,
        requestMoreItems,
    }) {
        this.dialog = dialog;
        this.image = image;
        this.closeButton = closeButton;
        this.previousButton = previousButton;
        this.nextButton = nextButton;
        this.counter = counter;
        this.title = title;
        this.caption = caption;
        this.loadStatus = loadStatus;
        this.exifInfo = exifInfo;
        this.stage = stage;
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
        this.pointerStart = null;
        this.boundPopState = (event) => this.handlePopState(event);
        this.bind();
    }

    bind() {
        this.closeButton?.addEventListener('click', () => this.requestClose());
        this.previousButton?.addEventListener('click', () => this.navigate(-1));
        this.nextButton?.addEventListener('click', () => this.navigate(1));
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
        document.addEventListener('keydown', (event) => this.handleKeydown(event));
        this.stage?.addEventListener('pointerdown', (event) => {
            if (!this.active || event.pointerType === 'mouse') {
                return;
            }
            this.pointerStart = {
                id: event.pointerId,
                x: event.clientX,
                y: event.clientY,
            };
        });
        this.stage?.addEventListener('pointerup', (event) => {
            if (!this.pointerStart || this.pointerStart.id !== event.pointerId) {
                return;
            }
            const deltaX = event.clientX - this.pointerStart.x;
            const deltaY = event.clientY - this.pointerStart.y;
            this.pointerStart = null;
            if (Math.abs(deltaX) >= 48 && Math.abs(deltaX) > Math.abs(deltaY) * 1.2) {
                this.navigate(deltaX < 0 ? 1 : -1);
            }
        });
        this.stage?.addEventListener('pointercancel', () => {
            this.pointerStart = null;
        });
        window.addEventListener('popstate', this.boundPopState);
    }

    setItems(items) {
        this.items = items;
        if (this.active && this.currentIndex >= items.length) {
            this.hide();
        } else if (this.active) {
            this.updatePosition();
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
        this.show(index, { historyMode: 'none' });
        return true;
    }

    open(index, focusSource) {
        if (!this.active) {
            this.focusBefore = focusSource || document.activeElement;
        }
        this.show(index, { historyMode: 'push' });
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

    show(index, { historyMode = 'push' } = {}) {
        if (index < 0 || index >= this.items.length) {
            return;
        }
        const direction = this.currentIndex >= 0 && index < this.currentIndex
            ? 'previous'
            : 'next';
        this.currentIndex = index;
        this.active = true;
        const item = this.items[index];
        this.writeHistory(item, index, historyMode);
        this.renderItem(item, index, direction);
        this.showDialog();
    }

    showDialog() {
        const wasOpen = this.dialog.open || this.dialog.hasAttribute('open');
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
            this.dialog.style.display = 'grid';
        }
        this.dialog.setAttribute('aria-hidden', 'false');
        document.body.classList.add('no-scroll');
        if (!wasOpen) {
            this.closeButton?.focus({ preventScroll: true });
        }
    }

    renderItem(item, index, direction) {
        const requestId = this.requestId + 1;
        this.requestId = requestId;
        this.abortRequests();

        const label = getGalleryItemLabel(item, index);
        const previewSource = this.getPreviewSource(index) || item.thumbnail;
        this.title.textContent = label;
        this.updatePosition();
        this.caption.textContent = [
            item.series,
            item.year,
            item.caption,
        ].filter(Boolean).join(' · ');
        this.caption.hidden = !this.caption.textContent;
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
        } else {
            this.image.removeAttribute('src');
        }
        void this.image.offsetWidth;
        this.image.classList.add(`is-entering-${direction}`);
        this.image.addEventListener('animationend', () => {
            this.image.classList.remove(
                'is-entering-next',
                'is-entering-previous'
            );
        }, { once: true });

        this.loadStatus.textContent = '正在加载原图…';
        this.exifInfo.textContent = '正在读取拍摄信息…';
        this.loadOriginal(item, requestId, previewSource);
        this.loadExif(item, requestId);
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
        const controller = new AbortController();
        this.mediaController = controller;
        const preloader = new Image();
        preloader.decoding = 'async';
        preloader.fetchPriority = 'high';

        try {
            await loadImageSource(preloader, item.original, {
                signal: controller.signal,
            });
            try {
                await preloader.decode();
            } catch {
                // The load event already confirms the image is displayable.
            }
            if (requestId !== this.requestId || !this.active) {
                return;
            }
            this.image.src = item.original;
            this.image.style.visibility = 'visible';
            this.loadStatus.textContent = '';
            this.prefetchAdjacent();
        } catch (error) {
            if (error.name === 'AbortError' || requestId !== this.requestId) {
                return;
            }
            this.image.classList.toggle('has-error', !previewSource);
            this.loadStatus.textContent = previewSource
                ? '原图暂时无法加载，正在显示预览图。'
                : '照片暂时无法加载。';
        } finally {
            if (this.mediaController === controller) {
                this.mediaController = null;
            }
        }
    }

    async loadExif(item, requestId) {
        const key = getExifKey(item);
        if (!key) {
            this.exifInfo.textContent = '这张照片没有可展示的拍摄信息。';
            return;
        }

        const controller = new AbortController();
        this.exifController = controller;
        try {
            const data = await fetchJson(`/exif/${encodeURIComponent(key)}`, {
                signal: controller.signal,
            });
            if (requestId === this.requestId && this.active) {
                this.exifInfo.textContent = formatExif(data);
            }
        } catch (error) {
            if (error.name !== 'AbortError' && requestId === this.requestId) {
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
                const preloader = new Image();
                preloader.decoding = 'async';
                loadImageSource(preloader, this.items[index].original, {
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
            ));
    }

    trapFocus(event) {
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
            this.navigate(-1);
        } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            this.navigate(1);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            this.requestClose();
        }
    }

    requestClose() {
        if (!this.active || this.closingFromHistory) {
            return;
        }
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
        this.cancelPendingNavigation();
        this.requestId += 1;
        this.abortRequests();
        this.image.removeAttribute('src');
        this.image.className = 'modal-content';
        this.image.style.visibility = 'hidden';
        this.image.alt = '';
        this.loadStatus.textContent = '';
        this.exifInfo.textContent = '';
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
