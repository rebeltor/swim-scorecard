/*
 * Tailwind CSS settings for assets/css/app.css.
 * Rebuild the styles from the app folder after changing index.php, app.js or app.input.css:
 *
 *   npx tailwindcss@3.4.19 -c src/styles/tailwind.config.js -i src/styles/app.input.css -o assets/css/app.css --minify
 */
module.exports = {
  content: { relative: true, files: ['../../index.php', '../../assets/js/app.js'] },
  theme: {
    extend: {
      colors: {
        deck: '#EAF1F5',
        ink: { DEFAULT: '#12263F', soft: '#4A5D75' },
        rope: '#CAD7E1',
        home: { DEFAULT: '#1660C2', bright: '#78B1FF', tint: '#DCE9FA' },
        away: { DEFAULT: '#F2B01E', ink: '#7A5200', tint: '#FDF0CF' },
        dq: '#5E6A7D',
        warn: { DEFAULT: '#8A4B00', tint: '#FFF1D6' },
        danger: '#B42318',
      },
      fontFamily: {
        sans: ['Barlow', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'],
        display: ['"Barlow Condensed"', 'Barlow', 'system-ui', 'sans-serif'],
      },
      boxShadow: { sheet: '0 -12px 40px rgba(18, 38, 63, 0.22)' },
    },
  },
  plugins: [],
};
