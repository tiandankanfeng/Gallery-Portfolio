(() => {
    const THEME_STORAGE_KEY = 'gallery-theme';
    const colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');

    function readStoredTheme() {
        try {
            const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
            return storedTheme === 'light' || storedTheme === 'dark' ? storedTheme : null;
        } catch {
            return null;
        }
    }

    function getSystemTheme() {
        return colorSchemeQuery.matches ? 'dark' : 'light';
    }

    let storedTheme = readStoredTheme();
    let currentTheme = storedTheme || getSystemTheme();
    document.documentElement.dataset.theme = currentTheme;

    function applyTheme(theme, shouldPersist = false) {
        currentTheme = theme;
        document.documentElement.dataset.theme = theme;

        if (document.body) {
            document.body.classList.toggle('dark', theme === 'dark');
        }

        const themeToggle = document.getElementById('theme-toggle');
        if (themeToggle) {
            const isDark = theme === 'dark';
            const actionLabel = isDark ? '切换到浅色模式' : '切换到深色模式';
            themeToggle.setAttribute('aria-pressed', String(isDark));
            themeToggle.setAttribute('aria-label', actionLabel);
            themeToggle.title = actionLabel;

            const moonIcon = themeToggle.querySelector('.theme-icon--moon');
            const sunIcon = themeToggle.querySelector('.theme-icon--sun');
            if (moonIcon && sunIcon) {
                moonIcon.hidden = isDark;
                sunIcon.hidden = !isDark;
            }
        }

        const themeColor = document.querySelector('meta[name="theme-color"]');
        if (themeColor) {
            themeColor.content = theme === 'dark' ? '#101514' : '#064e49';
        }

        if (shouldPersist) {
            storedTheme = theme;
            try {
                window.localStorage.setItem(THEME_STORAGE_KEY, theme);
            } catch {
                // The selected theme still applies for this page when storage is unavailable.
            }
        }
    }

    applyTheme(currentTheme);

    document.addEventListener('DOMContentLoaded', () => {
        applyTheme(currentTheme);

        const themeToggle = document.getElementById('theme-toggle');
        themeToggle?.addEventListener('click', () => {
            applyTheme(currentTheme === 'dark' ? 'light' : 'dark', true);
        });

        const currentYear = document.getElementById('current-year');
        if (currentYear) {
            currentYear.textContent = String(new Date().getFullYear());
        }
    });

    colorSchemeQuery.addEventListener?.('change', event => {
        if (!storedTheme) {
            applyTheme(event.matches ? 'dark' : 'light');
        }
    });

    window.addEventListener('storage', event => {
        if (event.key !== THEME_STORAGE_KEY) {
            return;
        }

        storedTheme = event.newValue === 'light' || event.newValue === 'dark'
            ? event.newValue
            : null;
        applyTheme(storedTheme || getSystemTheme());
    });
})();
