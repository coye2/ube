// Ube change: console color themes, after real console colors (retail, limited and regional editions). Colors
// only: no third-party logos. body = the shell, accent = the front panel parts, ui = the page's accent color.
export const THEMES = [
  { id: 'indigo', name: 'Indigo', body: null, ui: '#7c6cf0' },
  { id: 'jet', name: 'Jet Black', body: '#1d1d22', rough: 0.4, ui: '#a3a9b8' },
  { id: 'platinum', name: 'Platinum', body: '#c9cbce', metal: 0.5, rough: 0.35, accent: '#3a3b40', ui: '#bcc4d1' },
  { id: 'spice', name: 'Spice Orange', body: '#ef7a22', ui: '#f2903f' },
  { id: 'emerald', name: 'Emerald Blue (Japan)', body: '#119e9b', ui: '#2fc8c1' },
  { id: 'gold', name: 'Starlight Gold (Japan)', body: '#c9a447', metal: 0.6, rough: 0.3, ui: '#e3c262' },
  { id: 'pearl', name: 'Pearl White (Japan)', body: '#efece5', rough: 0.4, ui: '#d8cfbd' },
  { id: 'symphonic', name: 'Symphonic Green', body: '#9fd4a9', rough: 0.45, ui: '#7fd18f' },
  { id: 'char', name: 'Char Red (Japan)', body: '#c4242c', rough: 0.4, accent: '#2a1214', ui: '#ff4f57' },
  { id: 'q', name: 'Q Chrome (Japan)', body: '#b9bcc1', metal: 0.85, rough: 0.18, accent: '#18181b', ui: '#cdd2d9' },
  { id: 'tigers', name: 'Tigers Black (Japan)', body: '#151517', rough: 0.45, accent: '#f2c200', ui: '#f2c200' },
];
const KEY = 'ube.consoleTheme';
export const savedTheme = () => { try { return THEMES.find((t) => t.id === localStorage.getItem(KEY)) || THEMES[0]; } catch { return THEMES[0]; } };
export const saveTheme = (id) => { try { localStorage.setItem(KEY, id); } catch { /* fine */ } };
