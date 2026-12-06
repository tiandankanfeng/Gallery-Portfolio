(() => {
    const THEME_STORAGE_KEY = 'gallery-theme';

    function readStoredTheme() {
        try {
            const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
            return storedTheme === 'light' || storedTheme === 'dark' ? storedTheme : null;
        } catch {
            return null;
        }
    }

    // Darkroom Film Vault defaults to darkroom obsidian; users can switch to warm archival paper anytime.
    let storedTheme = readStoredTheme();
    let currentTheme = storedTheme || 'dark';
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
            themeToggle.setAttribute('aria-pressed', String(isDark));
            themeToggle.setAttribute('aria-label', isDark ? '切换至暖纸画册模式' : '切换至暗房模式');
            themeToggle.title = isDark ? '切换至暖纸画册模式' : '切换至暗房模式';

            const moonIcon = themeToggle.querySelector('.theme-icon--moon');
            const sunIcon = themeToggle.querySelector('.theme-icon--sun');
            if (moonIcon && sunIcon) {
                moonIcon.hidden = isDark;
                sunIcon.hidden = !isDark;
            }
        }

        const themeColor = document.querySelector('meta[name="theme-color"]');
        if (themeColor) {
            themeColor.content = theme === 'dark' ? '#0b0a09' : '#f5f1e9';
        }

        if (shouldPersist) {
            storedTheme = theme;
            try {
                window.localStorage.setItem(THEME_STORAGE_KEY, theme);
            } catch {
                // The selected theme still applies for this session when storage is unavailable.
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

    window.addEventListener('storage', (event) => {
        if (event.key !== THEME_STORAGE_KEY) {
            return;
        }

        storedTheme = event.newValue === 'light' || event.newValue === 'dark'
            ? event.newValue
            : null;
        applyTheme(storedTheme || 'dark');
    });
})();
