// 外观：背景颜色和字体大小，存在这台设备上。
// 在 <head> 里直接执行（不是模块），页面画出来之前就换好，不会先闪一下默认颜色。

(() => {
  const THEMES = ['', 'white', 'paper', 'green', 'gray', 'dark']; // 颜色在 style.css 里；'' 是默认的蓝紫色渐变
  const SIZES = [14, 16, 18, 20, 22];
  // 背景上直接放的文字颜色：[正文, 次要文字, 链接]，和 style.css 里浅色、夜间两套一致
  const TEXT = { light: ['#171c33', '#454d6b', '#3546a8'], dark: ['#e6e9f2', '#aab2c8', '#9db0ff'] };

  const rgb = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const light = (c) => rgb(c).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const worst = (c, kind) => Math.min(...TEXT[kind].map((t) => contrast(c, t)));
  /** 自选的背景颜色：配浅色还是夜间的文字；看不清时把颜色调浅或调深一点，直到看得清。 */
  function fit(color) {
    const dark = worst(color, 'dark') > worst(color, 'light'), to = dark ? 0 : 255, from = rgb(color);
    let c = color;
    for (let i = 1; i <= 50 && worst(c, dark ? 'dark' : 'light') < 4.5; i++) c = `#${from.map((v) => Math.round(v + (to - v) * i / 50).toString(16).padStart(2, '0')).join('')}`;
    return { dark, color: c };
  }

  const read = () => {
    let x = {};
    try { x = JSON.parse(localStorage.getItem('look')) ?? {}; } catch { /* 没有存过 */ }
    return { theme: THEMES.includes(x.theme) || (x.theme === 'custom' && /^#[0-9a-f]{6}$/i.test(x.color)) ? x.theme : '', color: /^#[0-9a-f]{6}$/i.test(x.color) ? x.color : '#cfe8e4', size: SIZES.includes(x.size) ? x.size : 16 };
  };
  function apply() {
    const { theme, color, size } = read(), root = document.documentElement, own = theme === 'custom' && fit(color);
    root.dataset.theme = own ? (own.dark ? 'dark' : '') : theme;
    for (const k of ['--bg-from', '--bg-mid', '--bg-to']) if (own) root.style.setProperty(k, own.color); else root.style.removeProperty(k);
    root.style.fontSize = size === 16 ? '' : `${size}px`;
  }
  const save = (x) => { localStorage.setItem('look', JSON.stringify({ ...read(), ...x })); apply(); };

  globalThis.look = { THEMES, SIZES, TEXT, read, save, apply, fit, contrast };
  if (globalThis.document) {
    apply();
    addEventListener('storage', (e) => { if (e.key === 'look' || e.key === null) apply(); }); // 别的标签页里改了，这里也跟着变
  }
})();
