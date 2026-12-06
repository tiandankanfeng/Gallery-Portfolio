function getRecordRatio(record) {
    const { naturalWidth, naturalHeight } = record.image;
    if (naturalWidth > 0 && naturalHeight > 0) {
        return naturalWidth / naturalHeight;
    }
    if (record.item.width > 0 && record.item.height > 0) {
        return record.item.width / record.item.height;
    }
    return 1;
}

function getMinimumIndex(values) {
    let minimumIndex = 0;
    for (let index = 1; index < values.length; index += 1) {
        if (values[index] < values[minimumIndex]) {
            minimumIndex = index;
        }
    }
    return minimumIndex;
}

export class MasonryLayout {
    constructor(container) {
        this.container = container;
        this.records = [];
        this.columnCount = 1;
        this.mode = 'masonry';
        this.frame = 0;
        this.savedAnchor = null;
    }

    rememberAnchor() {
        this.savedAnchor = this.captureAnchor();
    }

    setColumnCount(columnCount) {
        this.columnCount = Math.max(1, columnCount);
    }

    setMode(mode) {
        const nextMode = mode === 'contact' ? 'contact' : 'masonry';
        if (this.mode === nextMode) {
            return;
        }
        this.mode = nextMode;
        if (nextMode === 'contact') {
            this.container.style.removeProperty('height');
            this.records.forEach((record) => {
                if (record.wrapper) {
                    record.wrapper.style.removeProperty('width');
                    record.wrapper.style.removeProperty('height');
                    record.wrapper.style.removeProperty('transform');
                    record.wrapper.classList.add('is-positioned');
                }
            });
        } else {
            this.layoutNow();
        }
    }

    clear() {
        if (this.frame) {
            cancelAnimationFrame(this.frame);
            this.frame = 0;
        }
        this.records = [];
        this.savedAnchor = null;
        this.container.replaceChildren();
        this.container.style.removeProperty('height');
    }

    add(record) {
        this.records.push(record);
        this.container.appendChild(record.wrapper);
        this.schedule();
    }

    remove(record) {
        record.wrapper.remove();
        this.schedule({ preserveAnchor: true });
    }

    captureAnchor() {
        if (window.scrollY <= 0 || this.records.length === 0) {
            return null;
        }

        const headerBottom = Math.max(
            0,
            document.querySelector('.site-header')?.getBoundingClientRect().bottom || 0
        );
        const candidates = this.records
            .filter((record) => (
                record.status !== 'failed'
                && !record.hiddenByFilter
                && record.wrapper.isConnected
            ))
            .map((record) => {
                const rect = record.wrapper.getBoundingClientRect();
                return {
                    record,
                    rect,
                };
            })
            .filter(({ rect }) => (
                rect.bottom > headerBottom + 1
                && rect.top < window.innerHeight
            ))
            .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);

        return candidates.length > 0
            ? {
                wrapper: candidates[0].record.wrapper,
                edge: candidates[0].rect.top < headerBottom ? 'bottom' : 'top',
                offset: candidates[0].rect.top < headerBottom
                    ? candidates[0].rect.bottom - headerBottom
                    : candidates[0].rect.top - headerBottom,
            }
            : null;
    }

    restoreAnchor(anchor) {
        if (!anchor?.wrapper?.isConnected) {
            return;
        }
        const headerBottom = Math.max(
            0,
            document.querySelector('.site-header')?.getBoundingClientRect().bottom || 0
        );
        const rect = anchor.wrapper.getBoundingClientRect();
        const currentEdge = anchor.edge === 'bottom' ? rect.bottom : rect.top;
        const delta = currentEdge - headerBottom - anchor.offset;
        if (Math.abs(delta) > 0.5) {
            window.scrollBy(0, delta);
        }
    }

    schedule({ preserveAnchor = false } = {}) {
        if (this.frame) {
            return;
        }
        const anchor = preserveAnchor ? this.captureAnchor() : null;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this.layoutNow();
            this.restoreAnchor(anchor);
        });
    }

    layoutNow({ preserveAnchor = false, useSavedAnchor = false } = {}) {
        if (this.mode === 'contact') {
            this.container.style.removeProperty('height');
            this.records.forEach((record) => {
                if (record.status !== 'failed' && record.wrapper.isConnected) {
                    record.wrapper.classList.add('is-positioned');
                }
            });
            return;
        }

        const anchor = preserveAnchor
            ? ((useSavedAnchor
                && window.scrollY > 0
                && this.savedAnchor?.wrapper?.isConnected
                && !this.savedAnchor.wrapper.hidden)
                ? this.savedAnchor
                : this.captureAnchor())
            : null;
        const styles = getComputedStyle(this.container);
        const paddingLeft = Number.parseFloat(styles.paddingLeft) || 0;
        const paddingRight = Number.parseFloat(styles.paddingRight) || 0;
        const paddingTop = Number.parseFloat(styles.paddingTop) || 0;
        const paddingBottom = Number.parseFloat(styles.paddingBottom) || 0;
        const gap = Number.parseFloat(styles.columnGap) || 0;
        const availableWidth = Math.max(
            0,
            this.container.clientWidth - paddingLeft - paddingRight
        );
        const itemWidth = Math.max(
            1,
            (availableWidth - gap * (this.columnCount - 1)) / this.columnCount
        );
        const columnHeights = Array(this.columnCount).fill(0);

        const activeRecords = this.records
            .filter((record) => (
                record.status !== 'failed'
                && !record.hiddenByFilter
                && record.wrapper.isConnected
            ))
            .sort((a, b) => a.index - b.index);

        activeRecords.forEach((record) => {
            const columnIndex = getMinimumIndex(columnHeights);
            const ratio = getRecordRatio(record);
            const itemHeight = itemWidth / ratio;
            const x = paddingLeft + columnIndex * (itemWidth + gap);
            const y = paddingTop + columnHeights[columnIndex];

            record.columnIndex = columnIndex;
            record.wrapper.style.width = `${itemWidth}px`;
            record.wrapper.style.height = `${itemHeight}px`;
            record.wrapper.style.aspectRatio = String(ratio);
            record.wrapper.style.transform = `translate3d(${x}px, ${y}px, 0)`;
            record.wrapper.classList.add('is-positioned');
            record.image.sizes = `${Math.ceil(itemWidth)}px`;
            columnHeights[columnIndex] += itemHeight + gap;
        });

        const contentHeight = activeRecords.length > 0
            ? Math.max(0, ...columnHeights) - gap
            : 0;
        this.container.style.height = `${
            Math.max(0, paddingTop + contentHeight + paddingBottom)
        }px`;
        this.restoreAnchor(anchor);
    }
}
