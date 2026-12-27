import { paint, selected } from './anchor.js';
import { figureLine, parseFigure, replaceInside, withTables } from './figure.js';
import { L, lang, setLang, tr } from './i18n.js';
import { LANGS } from './langs.js';
import { inline, parseMd } from './md.js';
import brand from './brand.js';
import { htmlToText } from './paste.js';
import { collect, isChinese, Player } from './speech.js';

const $main = document.getElementById('main');

// ---------- 基础 ----------

/** 创建元素。字符串一律作为文本，不解析 HTML。 */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  return el;
}

let toastTimer;
function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 4000);
}

async function api(method, path, body) {
  const raw = body instanceof Blob;
  let r;
  try {
    r = await fetch(`/api${path}`, { method, headers: { 'x-btk': '1', ...(body && !raw ? { 'content-type': 'application/json' } : {}) }, body: raw ? body : body && JSON.stringify(body) });
  } catch { throw new Error(L('连不上服务器，请检查网络或服务是否在运行')); }
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/login') { showLogin(); throw Object.assign(new Error(L('请先登录')), { auth: true }); }
  if (!r.ok) throw new Error(tr(data.error) ?? L`请求失败（${r.status}）`);
  return data;
}

/** 按钮点击时执行异步操作：期间禁用，出错时提示。 */
const act = (fn) => async (ev) => {
  const b = ev.currentTarget;
  ev.preventDefault();
  const btn = b.tagName === 'FORM' ? b.querySelector('[type=submit]') : b;
  btn.disabled = true;
  try { await fn(b); } catch (e) { if (!e.auth) toast(e.message); } finally { btn.disabled = false; }
};

function dialog(title, ...kids) {
  const d = h('dialog', { 'aria-label': title }, h('div', { class: 'stack' }, h('h2', {}, title), ...kids));
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}
const cancel = () => h('button', { type: 'button', onclick: (e) => e.currentTarget.closest('dialog').close() }, L('取消'));

function confirmBox(title, text, label, fn) {
  const d = dialog(title, h('p', {}, text), h('div', { class: 'row' }, h('button', { class: 'danger', onclick: act(async () => { await fn(); d.close(); }) }, label), cancel()));
}

const COMMA = lang === 'zh' ? '、' : ', ';
const named = (t) => (lang === 'zh' ? `《${t}》` : `“${t}”`);
const LOCALE = lang === 'zh' ? 'zh-CN' : 'en';
const duration = (s) => (s < 5400 ? L`${Math.max(1, Math.round(s / 60))} 分钟` : L`${(s / 3600).toFixed(1)} 小时`);
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const wan = (n) => (lang !== 'zh' ? compact.format(n) : n >= 10000 ? L`${(n / 10000).toFixed(1)} 万` : String(n));
const words = (n) => (lang === 'zh' ? L`${wan(n)}${n >= 10000 ? '' : ' '}字` : L`${wan(n)} 字`);
const pad = (n) => String(n).padStart(2, '0');

// ---------- 路由与轮询 ----------

let view = 0, timer;
let beforeLeave = null; // 切换界面语言前要先保存的内容
let openCourse = null; // 正在看的课，拖进来的文件加到这里
/** 显示一个页面。load 取数据，draw 生成内容；busy(data) 为真时自动刷新，数据没变就不重画。 */
let refresh = () => {}; // 重新取数据并更新当前页，不改变滚动位置
async function page(load, draw, { busy = () => false, reading = false, shown: onShown } = {}) {
  const me = ++view;
  clearTimeout(timer);
  let shown;
  const step = async (first) => {
    clearTimeout(timer);
    // 正在选文字时先不自动更新，免得选择丢失
    if (first === null && document.querySelector('.readable') && !getSelection().isCollapsed) { timer = setTimeout(() => step(null), 2000); return; }
    let data;
    try { data = await load(); } catch (e) {
      if (me !== view || e.auth) return;
      if (first) { $main.replaceChildren(h('p', { class: 'note bad' }, e.message), h('p', {}, h('a', { href: '#/' }, L('回到首页')))); return; }
    }
    if (me !== view) return;
    const key = data && JSON.stringify(data);
    if (data && key !== shown) {
      shown = key;
      $main.className = reading ? 'reading' : '';
      $main.replaceChildren(...[draw(data)].flat(Infinity).filter(Boolean));
      if (first) { scrollTo(0, 0); onShown?.(data); }
      syncListening(first);
    }
    if (!data || busy(data)) { clearTimeout(timer); timer = setTimeout(() => step(null), 3000); }
  };
  refresh = () => step(false);
  await step(true);
}

function route() {
  document.querySelectorAll('dialog').forEach((d) => d.close());
  openCourse = null;
  tools = null;
  leaveListening();
  hideTools();
  const [, a, id, part, n, mark] = location.hash.split('/');
  document.getElementById('nav').hidden = false;
  beforeLeave = null;
  if (a === 'book') navFor(id); else setNav(['ask', 'models', 'account', 'books', 'courses'].includes(a) ? a : lastShelf());
  document.title = BRAND;
  if (a === 'models') return showModels();
  if (a === 'account') return showAccount();
  if (a === 'ask') return id ? showThread(null, id) : showDesk();
  if (a === 'book' && part === 'page' && n) return showPage(id, n);
  if (a === 'book' && part === 'read') return showRead(id, Number(n) || lastRead(id), mark);
  if (a === 'book' && part === 'marks') return showMarks(id);
  if (a === 'book' && part === 'ask') return n ? showThread(id, n) : showAsk(id);
  if (a === 'book' && n) return showLesson(id, n, mark);
  if (a === 'book' && id) return showBook(id);
  const kind = a === 'books' || a === 'courses' ? a : lastShelf();
  localStorage.setItem('shelf', kind);
  return showShelf(kind === 'courses');
}
const lastShelf = () => (localStorage.getItem('shelf') === 'courses' ? 'courses' : 'books');
const setNav = (key) => { for (const l of document.querySelectorAll('nav a')) l.classList.toggle('on', l.getAttribute('href') === `#/${key}`); };
/** 看某本书或某门课时，上面对应的一项保持选中。 */
async function navFor(id) {
  const find = () => state.books.find((b) => b.id === id);
  if (!find()) await loadState().catch(() => {});
  if (find() && location.hash.split('/')[2] === id) setNav(isTopic(find()) ? 'courses' : 'books');
}
addEventListener('hashchange', route);
const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };

function showLogin() {
  view++;
  clearTimeout(timer);
  document.getElementById('nav').hidden = true;
  $main.className = 'reading';
  $main.replaceChildren(h('form', { class: 'panel', onsubmit: act(async (f) => { await api('POST', '/login', { name: f.elements.name.value, password: f.password.value }); route(); }) },
    h('div', { class: 'login-logo' }, h('img', { src: '/logo-full', alt: brand.en }), lang === 'zh' && brand.zh !== brand.en && h('span', {}, brand.zh)),
    h('h1', {}, L('登录')),
    h('label', {}, h('span', {}, L('用户名')), h('input', { name: 'name', required: true, maxlength: 30, autocomplete: 'username', autocapitalize: 'none', value: localStorage.getItem('name') ?? '' })),
    h('label', {}, h('span', {}, L('密码')), h('input', { type: 'password', name: 'password', required: true, autocomplete: 'current-password' })),
    h('div', {}, h('button', { class: 'primary', type: 'submit' }, L('登录')))));
  [...$main.querySelectorAll('input')].find((i) => !i.value)?.focus();
}
document.getElementById('logout').addEventListener('click', act(async () => { await api('POST', '/logout'); showLogin(); }));

// ---------- 任务进度 ----------

const active = (b) => ['queued', 'running'].includes(b.job?.status);
const PASSED = /^通过$/.source.slice(1, -1), UNSURE = /^未核实$/.source.slice(1, -1); // 服务器给的核查结果，不翻译
const STEPS = { import: [L('正在下载网页'), L('下载网页')], scan: [L('正在读取页面'), L('读取页面')], vision: [L('AI 正在看原页识别'), L('AI 识别原页')], extract: [L('正在读书'), L('读书')], plan: [L('正在排课'), L('排课')], write: [L('正在写课'), L('写课')] };

function jobText(job) {
  if (job.status === 'queued') return L('排队中，前面的书完成后自动开始');
  const p = job.progress;
  const left = job.status === 'running' && p?.eta ? L`，大约还要 ${duration(p.eta)}` : '';
  const count = p?.total ? ` ${{ scan: L`${p.done}/${p.total} 页`, vision: L`${p.done}/${p.total} 页`, extract: L`${p.done}/${p.total} 段`, write: L`${p.done}/${p.total} 节` }[p.step] ?? `${p.done}/${p.total}`}` : '';
  const at = (k) => (p ? STEPS[p.step][k] + count : L('准备中'));
  return job.status === 'paused' ? L`已暂停（${at(1)}）` : at(0) + left;
}
function bar(job) {
  const p = job.progress;
  const i = h('i');
  i.style.width = p?.total ? `${Math.round(p.done / p.total * 100)}%` : '0%';
  return h('div', { class: 'bar' }, i);
}

// ---------- 书架 ----------

const BRAND = brand[lang] ?? brand.zh;
let state = { books: [], models: [], speed: {} };
const loadState = async () => {
  state = await api('GET', '/state');
  document.getElementById('version').replaceChildren(...(state.version ? [`${BRAND} ${state.version} · `, h('a', { href: brand.source, target: '_blank', rel: 'noreferrer' }, L('源代码'))] : []));
  document.getElementById('logout').hidden = !state.user;
  if (state.user) localStorage.setItem('name', state.user.name);
  return state;
};

const coverUrl = (b) => `/api/books/${b.cover.book}/cover?v=${b.cover.v}`;
/** 封面；没有图片时用书名的第一个字。 */
function spine(b) {
  if (b.cover) return h('img', { class: 'spine', src: coverUrl(b), alt: '' });
  let x = 0;
  for (const c of b.id) x = (x * 31 + c.charCodeAt(0)) % 360;
  const el = h('div', { class: 'spine', 'aria-hidden': 'true' }, [...b.title.replace(/[《》\s]/g, '')][0] ?? L('书'));
  el.style.background = `hsl(${x} 38% 36%)`;
  return el;
}

function bookStatus(b, books) {
  const { job, lessons: l } = b;
  if (job?.status === 'failed') return h('p', { class: 'small danger' }, job.type === 'vision' ? L('AI 识别没有完成，点开查看原因') : job.type !== 'generate' ? L('导入失败，点开查看原因') : L('生成中断，点开可以继续'));
  if (active(b) || job?.status === 'paused') return [bar(job), h('p', { class: 'small muted num' }, jobText(job))];
  if (isTopic(b) && !b.source.books.length) return h('p', { class: 'small muted' }, L('还没有书'));
  if (unread(b)) return h('p', { class: 'small muted num' }, notStarted(b));
  if (!l.total && b.waiting) {
    const list = inOrder(b, books), done = list.length - b.waiting, now = list.some(active);
    return [bar({ progress: { done, total: list.length } }), h('p', { class: 'small muted num' }, L`已导入 ${done} / ${list.length} 本${now ? L('，正在读取') : L('，点开后可以开始读取')}`)];
  }
  if (!l.total) return h('p', { class: 'small muted' }, L`约 ${words(b.tokens ?? 0)}，还没有课程`);
  return h('p', { class: 'small muted num' }, L`共 ${l.total} 节，写好 ${l.ready} 节，学完 ${l.done} 节`);
}

const isTopic = (b) => b.source.type === 'topic';
/** 按“上中下、第几册、数字”的先后比较书名。 */
const cn = [.../零一二三四五六七八九/.source].join('');
const number = (s) => { const [a, b] = /十/.test(s) ? s.split(/十/) : [null, s]; return (a === null ? 0 : (a ? cn.indexOf(a) : 1) * 10) + (b ? cn.indexOf(b) : 0); };
const sortKey = (s) => s.replace(/[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九]/g, (x) => number(x)).replace(/([上中下])(?=[册冊卷部篇集编編]|[\s)）\]】]|\.\w+$|$)/g, (x) => ({ 上: 1, 中: 2, 下: 3 })[x]);
const order = new Intl.Collator('zh-CN', { numeric: true });
const byName = (f) => (a, b) => order.compare(sortKey(f(a)), sortKey(f(b)));

const shelfItem = (books) => (b) => h('li', { class: 'book' }, spine(b),
  h('div', {}, h('h2', {}, h('a', { href: `#/book/${b.id}` }, b.title), isTopic(b) && h('span', { class: 'tag' }, L`${b.source.books.length} 本书`)), bookStatus(b, books)),
  h('div', { class: 'act' }, h('a', { class: 'btn', href: `#/book/${b.id}` }, b.lessons.ready ? L('去学习') : L('打开')), readingSelect(b)));

// ---------- 阅读状态和排序 ----------

const READING = { unread: L('未读'), reading: L('正在读'), read: L('已读') };
const readingSelect = (b) => h('select', { class: `reading-state is-${b.reading.status}`, 'aria-label': L`“${b.title}”的阅读状态`, onchange: async (e) => {
  try { await api('PUT', `/books/${b.id}/reading`, { status: e.target.value }); await refresh(); } catch (x) { if (!x.auth) toast(x.message); }
} }, Object.entries(READING).map(([k, x]) => h('option', { value: k, selected: k === b.reading.status }, x)));

const progressOf = (b) => (b.lessons.total ? b.lessons.done / b.lessons.total : -1);
const SORTS = {
  added: [L('最近加入'), () => 0], // 服务器给的就是这个顺序
  oldest: [L('最早加入'), (a, b) => a.created.localeCompare(b.created)],
  opened: [L('最近打开'), (a, b) => (b.reading.opened ?? '').localeCompare(a.reading.opened ?? '')],
  title: [L('名称'), byName((b) => b.title)],
  longest: [L('内容从多到少'), (a, b) => (b.tokens ?? 0) - (a.tokens ?? 0)],
  shortest: [L('内容从少到多'), (a, b) => (a.tokens || Infinity) - (b.tokens || Infinity)],
  progress: [L('学习进度'), (a, b) => progressOf(b) - progressOf(a)],
};
let readingFilter = 'all';

/** 课或书的列表，可以按阅读状态筛选、排序。 */
function shelfList(list, books, kind) {
  const ul = h('ul', { class: 'books' }), none = h('p', { class: 'muted', hidden: true }, L('没有这个状态的。'));
  const draw = () => {
    const by = SORTS[localStorage.getItem(`sort:${kind}`)] ?? SORTS.added;
    const shown = list.filter((b) => readingFilter === 'all' || b.reading.status === readingFilter).sort(by[1]);
    ul.replaceChildren(...shown.map(shelfItem(books)));
    none.hidden = shown.length > 0;
  };
  const sort = localStorage.getItem(`sort:${kind}`) ?? 'added';
  draw();
  return [
    h('div', { class: 'row between shelf-tools' },
      h('div', { class: 'choices', role: 'group', 'aria-label': L('阅读状态') }, [['all', L('全部')], ...Object.entries(READING)].map(([k, x]) => h('label', {}, h('input', { type: 'radio', name: 'reading', checked: k === readingFilter, onchange: () => { readingFilter = k; draw(); } }), h('span', {}, `${x} ${k === 'all' ? list.length : list.filter((b) => b.reading.status === k).length}`)))),
      h('label', { class: 'sort' }, h('span', {}, L('排序')), h('select', { onchange: (e) => { localStorage.setItem(`sort:${kind}`, e.target.value); draw(); } }, Object.entries(SORTS).map(([k, [x]]) => h('option', { value: k, selected: k === sort }, x))))),
    ul, none];
}

const showShelf = (courses) => page(loadState, ({ books, models }) => {
  const list = books.filter((b) => isTopic(b) === courses);
  document.title = `${courses ? L('课') : L('书')} · ${BRAND}`;
  return [
    h('div', { class: 'row between head' }, h('h1', {}, courses ? L('课') : L('书')), h('div', { class: 'row' }, list.length > 0 && (courses ? h('button', { class: 'primary', onclick: () => courseDialog() }, L('新建课')) : addButtons()), backupButton())),
    books.some((b) => !isTopic(b) && b.chunks > 0) && h('a', { class: 'ask-entry', href: '#/ask' }, h('strong', {}, L('向书提问')), h('span', { class: 'small muted' }, L('选一本或几本书，让 AI 根据书里的内容回答'))),
    !models.length && h('p', { class: 'note' }, L('还没有设置 AI 模型，生成课程前需要先'), h('a', { href: '#/models' }, L('添加一个模型')), L('。')),
    !list.length && courses && h('div', { class: 'empty' }, h('h2', {}, L('建一门课')), h('p', { class: 'muted' }, L('把一本或几本书放在一起，按顺序排成一套课程。')), h('button', { class: 'primary', onclick: () => courseDialog() }, L('新建课'))),
    !list.length && !courses && h('div', { class: 'empty' }, h('h2', {}, L('放进第一本书')), h('p', { class: 'muted' }, L('选一个学习周期，AI 会读完整本书，排好课，再一节一节讲给你。')), addButtons(), h('p', { class: 'small muted' }, L('支持 PDF、EPUB、Word、TXT、MD 和书页照片，也可以把文件拖到这里'))),
    list.length > 0 && shelfList(list, books, courses ? 'courses' : 'books'),
  ];
}, { busy: (s) => s.books.some(active) });

/** 课里的书，按顺序列出。 */
const inOrder = (t, books) => t.source.books.map((id) => books.find((b) => b.id === id)).filter(Boolean);
/** 有页面没读，也没有在读：等用户手动开始。 */
const unread = (b) => !!b.pages && b.pages.read < b.pages.total && !active(b) && !['paused', 'failed'].includes(b.job?.status === 'done' ? '' : b.job?.status);
const notStarted = (b) => (b.pages.read ? L`读取已停止，读了 ${b.pages.read} / ${b.pages.total} 页` : L`共 ${b.pages.total} 页，还没有开始读取`);
const volumeState = (b) => h('span', { class: 'small muted num' }, b.job && b.job.type !== 'generate' && (active(b) || b.job.status === 'paused') ? jobText(b.job) : unread(b) ? notStarted(b) : b.chunks ? L`约 ${words(b.tokens)}` : L('导入没有完成'));

/** 一门课的书：上传、从书架加入、上下调顺序、移出。 */
function courseBooks(t) {
  const list = inOrder(t, t.volumes);
  const save = (ids, focus) => act(async () => {
    await api('PUT', `/topics/${t.id}`, { books: ids });
    await route();
    if (focus) [...document.querySelectorAll('.course-books button')].find((b) => b.getAttribute('aria-label') === focus && !b.disabled)?.focus();
  });
  const move = (i, by) => { const ids = list.map((b) => b.id); const [x] = ids.splice(i, 1); ids.splice(i + by, 0, x); return ids; };
  return h('div', { class: 'panel stack course-books' },
    h('div', { class: 'row between' }, h('h2', {}, L('课里的书')), h('div', { class: 'row' }, uploadButton(t.id, !list.length), h('button', { onclick: () => pickDialog(t) }, L('从书架加入')))),
    readAll(t, list),
    list.length ? h('ol', { class: 'files' }, list.map((b, i) => h('li', {}, h('span', { class: 'num muted no' }, i + 1), h('span', {}, h('a', { href: `#/book/${b.id}` }, b.title), ' ', volumeState(b)),
      (b.pages || b.chunks > 0) && h('a', { class: 'btn slim', href: `#/book/${b.id}/read`, 'aria-label': L`阅读 ${b.title}` }, L('阅读')),
      h('button', { class: 'icon', disabled: i === 0, 'aria-label': L`上移 ${b.title}`, onclick: save(move(i, -1), L`上移 ${b.title}`) }, '↑'),
      h('button', { class: 'icon', disabled: i === list.length - 1, 'aria-label': L`下移 ${b.title}`, onclick: save(move(i, 1), L`下移 ${b.title}`) }, '↓'),
      h('button', { class: 'icon', 'aria-label': L`移出 ${b.title}`, title: L('从这门课移出，书仍在书架上'), onclick: save(list.filter((x) => x !== b).map((x) => x.id)) }, '✕'))))
      : h('p', { class: 'muted' }, L('还没有书。上传新的书，或从书架上选。也可以把文件拖到这里。')),
    list.length > 1 && h('div', { class: 'row between' }, h('p', { class: 'small muted' }, L('按从上到下的顺序讲课。')), h('button', { class: 'link small', onclick: save([...list].sort(byName((b) => b.title)).map((b) => b.id)) }, L('按书名排序'))));
}

/** 一次开始、暂停或停止读取课里的所有书。 */
function readAll(t, list) {
  const scan = list.filter((b) => b.job?.type === 'scan'), run = scan.filter(active), paused = scan.filter((b) => b.job.status === 'paused');
  const idle = list.filter((b) => !active(b) && (unread(b) || (!['generate', 'vision'].includes(b.job?.type) && ['paused', 'failed'].includes(b.job?.status))));
  if (!idle.length && !run.length) return null;
  const all = (action, text) => act(async () => { const r = await api('POST', `/topics/${t.id}/read`, { action }); toast(text(r.count)); await refresh(); });
  return h('div', { class: 'row' },
    idle.length > 0 && h('button', { class: 'primary', onclick: all('start', (n) => L`${n} 本书已排队，会一本接一本读`) }, run.length ? L`其余也开始读取（${idle.length} 本）` : L`全部开始读取（${idle.length} 本）`),
    run.length > 0 && h('button', { onclick: all('pause', (n) => L`已暂停 ${n} 本`) }, L('全部暂停')),
    run.length + paused.length > 0 && h('button', { onclick: all('stop', (n) => L`已停止 ${n} 本，读好的页都保留`) }, L('全部停止')));
}

/** 从书架选书加入课。 */
function pickDialog(t) {
  const rest = state.books.filter((b) => !isTopic(b) && !t.source.books.includes(b.id)).sort(byName((b) => b.title));
  if (!rest.length) { dialog(L('从书架加入'), h('p', {}, L('书架上没有其他书了，可以上传新的书。')), h('div', {}, h('button', { onclick: (e) => e.currentTarget.closest('dialog').close() }, L('关闭')))); return; }
  const boxes = rest.map((b) => h('input', { type: 'checkbox', value: b.id, onchange: count }));
  const submit = h('button', { class: 'primary', type: 'submit', disabled: true }, L('加入'));
  function count() { const n = boxes.filter((b) => b.checked).length; submit.disabled = !n; submit.textContent = n ? L`加入 ${n} 本` : L('加入'); }
  const d = dialog(L('从书架加入'), h('form', { onsubmit: act(async () => {
    await api('POST', `/topics/${t.id}/books`, { books: boxes.filter((b) => b.checked).map((b) => b.value) });
    d.close();
    route();
  }) }, h('div', { class: 'toc' }, rest.map((b, i) => h('label', {}, boxes[i], h('span', {}, b.title)))), h('div', { class: 'row' }, submit, cancel())));
}

/** 新建课，或修改课的信息。 */
function courseDialog(t) {
  const area = (name, label, rows, max, hint, placeholder) => h('label', {}, h('span', {}, label), h('textarea', { name, rows, maxlength: max, placeholder, value: t?.source[name] ?? '' }), h('span', { class: 'small muted' }, hint));
  const d = dialog(t ? L('修改课的信息') : L('新建课'), h('form', { onsubmit: act(async (f) => {
    const body = { title: f.elements.title.value, intro: f.elements.intro.value, goal: f.elements.goal.value };
    const r = await api(t ? 'PUT' : 'POST', t ? `/topics/${t.id}` : '/topics', body);
    d.close();
    go(`#/book/${r.id}`);
  }) },
    h('label', {}, h('span', {}, L('课的名称')), h('input', { name: 'title', required: true, maxlength: 200, value: t?.title ?? '', placeholder: L('例如：中国古代兵法') })),
    area('intro', L('简介（可不填）'), 3, 1000, L('给自己和其他用户看的说明。'), ''),
    area('goal', L('学习要求（可不填）'), 3, 300, L('会告诉 AI，用来安排重点、例子和练习。最多 300 字。'), L('例如：我是初学者，想把书里的方法用在日常管理上')),
    !t && h('p', { class: 'small muted' }, L('建好后进入这门课，再上传书或从书架加入书。')),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, t ? L('保存') : L('建立')), cancel())));
}

function uploadButton(topic, primary = true) {
  const input = h('input', { type: 'file', accept: '.pdf,.epub,.docx,.txt,.md,.jpg,.jpeg,.png,.webp', multiple: true, hidden: true, onchange: () => { addFiles([...input.files], topic); input.value = ''; } });
  return [h('button', { class: primary ? 'primary' : '', onclick: () => input.click() }, L('上传书')), input];
}
const addButtons = () => h('div', { class: 'row' }, uploadButton(), h('button', { onclick: importDialog }, L('从网页导入')), h('button', { onclick: pasteDialog }, L('粘贴文字')));

// ---------- 备份和导入 ----------

const backupButton = () => h('button', { onclick: () => backupDialog() }, L('备份和导入'));
const canBackup = (b) => isTopic(b) || b.chunks > 0 || !!b.pages;
const fileSize = (n) => (n >= 1e9 ? `${(n / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1048576))} MB`);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

/** 只备份一本书或一门课；不给 b 时可以选几本，也可以导入。 */
function backupDialog(b) {
  const list = state.books.filter(canBackup), mine = h('input', { type: 'checkbox', checked: true });
  const boxes = b ? [] : list.map((x) => h('input', { type: 'checkbox', value: x.id, checked: true, onchange: count }));
  const save = h('button', { class: 'primary', type: 'submit' }, L('导出备份'));
  function count() { save.disabled = !boxes.some((x) => x.checked); }
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    const ids = b ? [b.id] : boxes.filter((x) => x.checked).map((x) => x.value), one = b ?? (ids.length === 1 && list.find((x) => x.id === ids[0]));
    const q = new URLSearchParams({ ids: ids.join(), name: one ? `${one.title} ${today()}` : `${BRAND} ${today()}`, ...(mine.checked ? { mine: 1 } : {}) });
    h('a', { href: `/api/backup?${q}`, download: '' }).click();
    d.close();
    toast(L('正在准备备份文件，书多时要等一会儿，准备好后浏览器会开始下载'));
  } },
    b ? h('p', {}, isTopic(b) ? L('会导出这门课，以及课里所有的书：原书、课程、识别的文字、译文和封面。') : L('会导出这本书的原书、课程、识别的文字、译文和封面。')) : h('p', {}, L('选择要导出的书和课。选了课，课里的书会自动带上。')),
    !b && h('div', { class: 'row between' }, h('span', { class: 'muted small' }, L('每本书都连同原书、课程和译文一起导出。')), h('button', { type: 'button', class: 'link', onclick: () => { const on = boxes.some((x) => !x.checked); for (const x of boxes) x.checked = on; count(); } }, L('全选或全不选'))),
    !b && h('div', { class: 'toc' }, list.map((x, i) => h('label', {}, boxes[i], h('span', {}, x.title, isTopic(x) && h('span', { class: 'muted' }, L('（课）')))))),
    h('label', { class: 'check' }, mine, h('span', {}, L('带上我的学习进度、书签、笔记和提问'))),
    h('p', { class: 'small muted' }, L('发给别人时可以不选。其他用户的记录、账号、模型设置和密钥不会导出。')),
    h('div', { class: 'row' }, save, cancel()));
  const pick = h('input', { type: 'file', accept: '.btk', hidden: true, onchange: () => { const [f] = pick.files; pick.value = ''; if (f) { d.close(); importBackup(f); } } });
  const d = b ? dialog(L('导出备份'), form) : dialog(L('备份和导入'),
    h('div', { class: 'stack' }, h('h3', {}, L('导入')), h('p', {}, L('选择在这台或另一台设备上导出的 .btk 备份文件。')), h('div', {}, h('button', { type: 'button', class: list.length ? '' : 'primary', onclick: () => pick.click() }, L('选择备份文件')), pick)),
    list.length > 0 && h('div', { class: 'stack' }, h('h3', {}, L('导出')), form),
    !list.length && h('div', {}, cancel()));
}

/** 上传备份，列出里面的内容；已经有的书由用户选择保留还是替换。 */
async function importBackup(file) {
  const d = dialog(L('导入备份'), h('p', { role: 'status' }, L`正在上传并检查（${fileSize(file.size)}），请不要关闭网页…`));
  let r;
  try { r = await api('POST', `/backup?name=${encodeURIComponent(file.name)}`, file); } catch (e) {
    if (!e.auth) d.firstChild.replaceChildren(h('h2', {}, L('导入备份')), h('p', { class: 'note bad' }, e.message), h('div', {}, h('button', { onclick: () => d.close() }, L('关闭'))));
    return;
  }
  let sent = false;
  const drop = () => { if (!sent) api('DELETE', `/backup/${r.token}`).catch(() => {}); };
  if (!d.open) { drop(); return; }
  d.addEventListener('close', drop);
  const had = r.items.filter((x) => x.existing), lessons = (n) => (n ? L`${n} 节课` : L('没有课程'));
  // 这里还没有课程、备份里有的，默认换成备份里的；其他默认不动现有的
  const choice = new Map(had.map((x) => [x.id, h('select', { 'aria-label': L`怎么处理“${x.title}”` }, h('option', { value: 'keep' }, L('保留现有的')), h('option', { value: 'replace', selected: x.lessons > 0 && !x.existing.lessons }, L('换成备份里的')))]));
  d.firstChild.replaceChildren(h('h2', {}, L('导入备份')), h('form', { onsubmit: act(async () => {
    const replace = [...choice].filter(([, s]) => s.value === 'replace').map(([id]) => id);
    sent = true;
    let x;
    try { x = await api('POST', `/backup/${r.token}`, { replace }); } catch (e) { d.close(); throw e; }
    d.close();
    toast(L`导入完成：新增 ${x.added}，替换 ${x.replaced}，保留原有 ${x.kept}`);
    go(x.id ? `#/book/${x.id}` : x.course ? '#/courses' : '#/books');
  }) },
    h('p', {}, L('备份里有：')),
    h('ul', { class: 'files backup' }, r.items.map((x) => h('li', {}, h('span', {}, x.title, x.topic && h('span', { class: 'muted' }, L('（课）')), h('span', { class: 'small muted num' }, ` ${lessons(x.lessons)}`), x.existing && h('span', { class: 'small muted num block' }, L`这里已有“${x.existing.title}”，${lessons(x.existing.lessons)}`)), choice.get(x.id)))),
    had.length > 0 && h('p', { class: 'small muted' }, L('换成备份里的：这台设备上这本书原来的课程、译文和校对过的文字会被代替，无法恢复；所有人的书签、笔记、提问和学习记录会保留。')),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('开始导入')), cancel())));
}

const isImage = (f) => /\.(?:jpe?g|png|webp)$/i.test(f.name);
/** 照片先在浏览器里摆正方向、缩到合适大小再上传。 */
async function prepare(file, image = isImage(file)) {
  if (!image) return file;
  try {
    const img = await createImageBitmap(file);
    const k = Math.min(1, 3000 / Math.max(img.width, img.height));
    const c = h('canvas', { width: Math.round(img.width * k), height: Math.round(img.height * k) });
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    img.close();
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    return new File([blob], file.name.replace(/\.\w+$/, '.jpg'), { type: 'image/jpeg' });
  } catch { throw new Error(L`《${file.name}》打不开，请换成 JPG 或 PNG 图片`); }
}

/** 上传完的书加入课，并留在课的页面。 */
async function putInCourse(topic, ids) {
  await api('POST', `/topics/${topic}/books`, { books: ids });
  if (openCourse === topic) await route();
}

async function upload(file, topic) {
  toast(L`正在上传《${file.name}》…`);
  try {
    file = await prepare(file);
    const r = await api('POST', `/books?name=${encodeURIComponent(file.name)}`, file);
    if (topic) { await putInCourse(topic, [r.id]); toast(r.existed ? L('书架上已有这本书，已加入这门课') : L('上传完成，已加入这门课')); return; }
    toast(r.existed ? L('这本书已经在书架上了') : L('上传完成'));
    go(`#/book/${r.id}`);
  } catch (e) { if (!e.auth) toast(e.message); }
}
addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); document.body.classList.add('drop'); } });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('drop'); });
addEventListener('drop', (e) => { e.preventDefault(); document.body.classList.remove('drop'); if (!document.querySelector('dialog') && !document.getElementById('nav').hidden) addFiles([...e.dataTransfer?.files ?? []], openCourse); });

const addFiles = (files, topic) => {
  const backup = files.find((f) => /\.btk$/i.test(f.name));
  if (backup) { importBackup(backup); return; }
  if (files.length === 1) upload(files[0], topic); else if (files.length) filesDialog(files, topic); };

/** 一次选了多个文件：调整顺序后合成一本书、放进一门新课，或各自成书。topic 是正在看的课，书会加到里面。 */
function filesDialog(files, topic) {
  files.sort(byName((f) => f.name));
  const title = h('input', { required: true, maxlength: 200 });
  const titleRow = h('label', {}, h('span', {}, ''), title);
  const list = h('ol', { class: 'files' });
  const tip = h('p', { class: 'small muted' });
  const status = h('div', { role: 'status' });
  const submit = h('button', { class: 'primary', type: 'submit' }, L('合成一本书'));
  const how = () => form.elements.how.value;
  const radio = (value, label, on) => h('label', {}, h('input', { type: 'radio', name: 'how', value, checked: on }), h('span', {}, label));
  const form = h('form', { onchange: refresh, onsubmit: act(send) },
    h('fieldset', {}, h('legend', {}, L`选了 ${files.length} 个文件`), h('div', { class: 'choices' }, radio('merge', L('合成一本书'), !topic), radio('each', L('每个文件一本书'), !!topic), !topic && radio('topic', L('每个文件一本书，放进一门新课'), false))),
    titleRow, tip, list, status, h('div', { class: 'row' }, submit, cancel()));
  const d = dialog(L('添加多个文件'), form);
  draw();

  function refresh() {
    const k = how();
    titleRow.hidden = title.disabled = k === 'each';
    tip.hidden = k === 'each' && !topic;
    titleRow.firstChild.textContent = k === 'topic' ? L('课的名称') : L('书名');
    tip.textContent = k !== 'merge' ? L('适合上下册、多册的书。课程按从上到下的顺序讲，每本书也可以单独学。') : L`从上到下就是书里的先后顺序。${files.every(isImage) ? L('每张图片是一页。') : L('每个文件的名字会作为一级标题。')}`;
    submit.textContent = k === 'merge' ? L('合成一本书') : L`添加 ${files.length} 本书`;
  }
  function draw(focus) {
    const move = (i, by) => () => { const [x] = files.splice(i, 1); files.splice(i + by, 0, x); draw([i + by, by]); };
    list.replaceChildren(...files.map((f, i) => h('li', {}, h('span', {}, f.name),
      h('button', { type: 'button', class: 'icon', disabled: i === 0, 'aria-label': L`上移 ${f.name}`, onclick: move(i, -1) }, '↑'),
      h('button', { type: 'button', class: 'icon', disabled: i === files.length - 1, 'aria-label': L`下移 ${f.name}`, onclick: move(i, 1) }, '↓'),
      h('button', { type: 'button', class: 'icon', disabled: files.length === 1, 'aria-label': L`去掉 ${f.name}`, onclick: () => { files.splice(i, 1); draw(); } }, '✕'))));
    if (focus) list.children[focus[0]].querySelectorAll('button')[focus[1] < 0 ? 0 : 1].focus();
    refresh();
  }
  async function send() {
    const kind = how(), merge = kind === 'merge', ids = [], parts = [], failed = [];
    const todo = [...files];
    for (const [i, f] of todo.entries()) {
      if (!d.open) return; // 中途取消
      status.replaceChildren(h('p', { class: 'muted num' }, L`正在上传 ${i + 1} / ${todo.length}：${f.name}`));
      try {
        const file = await prepare(f);
        const r = await api('POST', `/${merge ? 'parts' : 'books'}?name=${encodeURIComponent(file.name)}`, file);
        if (merge) parts.push(r.part); else if (!ids.includes(r.id)) ids.push(r.id);
      } catch (e) {
        if (e.auth) throw e;
        failed.push(e.message.includes(f.name) ? e.message : `《${f.name}》：${e.message}`);
      }
    }
    if (!d.open) return;
    if (topic && ids.length) await api('POST', `/topics/${topic}/books`, { books: ids });
    if (failed.length) {
      // 合并时缺一篇就不合并，避免书的内容不完整却没有察觉
      status.replaceChildren(h('div', { class: 'note bad' }, merge ? L('还没有合并。去掉或换掉下面的文件后再试：') : kind === 'topic' ? L('其余的书已经加入书架，但还没有建立课。去掉或换掉下面的文件后再试：') : L`下面的文件没有添加，其余已经加入${topic ? L('这门课') : L('书架')}：`, h('ul', {}, failed.map((x) => h('li', {}, x)))));
      return;
    }
    if (merge) {
      const r = await api('POST', '/merge', { title: title.value, parts });
      d.close();
      if (topic) { await putInCourse(topic, [r.id]); toast(L('已合成一本书，并加入这门课')); return; }
      toast(r.existed ? L('这本书已经在书架上了') : L('已合成一本书'));
      go(`#/book/${r.id}`);
    } else if (kind === 'topic') {
      const r = await api('POST', '/topics', { title: title.value, books: ids });
      d.close();
      go(`#/book/${r.id}`);
    } else { d.close(); toast(L`已添加 ${todo.length} 本书`); if (!topic) go('#/books'); else if (openCourse === topic) route(); }
  }
}

function pasteDialog() {
  const title = h('input', { required: true, maxlength: 100 });
  const count = h('p', { class: 'small muted num', role: 'status' }, L('还没有内容'));
  const text = h('textarea', { rows: 12, required: true, oninput: refresh, onpaste: (e) => {
    const html = e.clipboardData.getData('text/html');
    const s = html && htmlToText(html);
    if (!s) return;
    e.preventDefault();
    text.setRangeText(s, text.selectionStart, text.selectionEnd, 'end');
    refresh();
  } });
  function refresh() {
    const heads = text.value.split('\n').filter((l) => /^\s*#{1,2}\s+\S/.test(l)).length;
    const n = text.value.replace(/\s/g, '').length;
    count.textContent = n ? `${words(n)}${heads ? L`，${heads} 个标题` : L('，没有识别到“# ”标题')}` : L('还没有内容');
  }
  const d = dialog(L('粘贴文字'), h('form', { onsubmit: act(async () => {
    const name = title.value.trim().replace(/[\\/]/g, ' ');
    const r = await api('POST', `/books?name=${encodeURIComponent(`${name}.txt`)}`, new Blob([text.value]));
    d.close();
    toast(r.existed ? L('这本书已经在书架上了') : L('已加入书架'));
    go(`#/book/${r.id}`);
  }) },
    h('label', {}, h('span', {}, L('书名')), title),
    h('label', {}, h('span', {}, L('正文')), text, h('span', { class: 'small muted' }, L('粘贴时会尽量保留原来的标题。需要自己分章时，在标题行前面加 # 和一个空格。很长的在线文档可能没有复制完整，请检查结尾。'))),
    count,
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('加入书架')), cancel())));
}

function importDialog() {
  const result = h('div', { class: 'stack' });
  const form = h('form', { onsubmit: act(look) },
    h('label', {}, h('span', {}, L('书的网页链接')), h('input', { name: 'url', type: 'url', required: true, placeholder: 'https://', autocomplete: 'off' }), h('span', { class: 'small muted' }, L('可以是目录页、单页书，或 PDF、EPUB、Word、TXT 的下载链接。需要登录或付费的页面、飞书等在线文档不能直接读取。'))),
    h('details', {}, h('summary', {}, L('识别不准时调整')), h('div', { class: 'cols' },
      h('label', {}, h('span', {}, L('页面类型')), h('select', { name: 'mode' }, h('option', { value: 'auto' }, L('自动判断')), h('option', { value: 'toc' }, L('目录页')), h('option', { value: 'single' }, L('整本书在这一页')))),
      h('label', {}, h('span', {}, L('章节网址包含')), h('input', { name: 'match', placeholder: L('例如 /chapter/') })))),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('查看内容')), cancel()));
  const d = dialog(L('从网页导入'), form, result);

  async function look() {
    const q = { url: form.url.value, mode: form.mode.value, match: form.match.value };
    result.replaceChildren(h('p', { class: 'muted' }, L('正在读取网页…')));
    let p;
    try { p = await api('POST', '/import/preview', q); } catch (e) { if (!e.auth) result.replaceChildren(h('p', { class: 'note bad' }, e.message), h('div', {}, h('button', { onclick: () => { d.close(); pasteDialog(); } }, L('粘贴文字')))); return; }
    const title = h('input', { value: p.title, required: true });
    const boxes = (p.chapters ?? []).map((c) => h('input', { type: 'checkbox', checked: true, value: c.url, onchange: count }));
    const total = h('span', { class: 'muted num' });
    const start = h('button', { class: 'primary', onclick: act(async () => {
      const r = await api('POST', '/import', { ...q, title: title.value, skip: boxes.filter((b) => !b.checked).map((b) => b.value) });
      d.close();
      go(`#/book/${r.id}`);
    }) }, L('开始导入'));
    function count() {
      const n = boxes.filter((b) => b.checked).length;
      total.textContent = L`已选 ${n} / ${boxes.length} 章，约需 ${duration(n * 1.3)}`;
      start.disabled = !n;
    }
    result.replaceChildren(
      h('label', {}, h('span', {}, L('书名')), title),
      p.chapters ? h('div', { class: 'stack' },
        h('div', { class: 'row between' }, total, h('button', { class: 'link', onclick: () => { const on = boxes.some((b) => !b.checked); for (const b of boxes) b.checked = on; count(); } }, L('全选或全不选'))),
        h('div', { class: 'toc' }, p.chapters.map((c, i) => h('label', {}, boxes[i], h('span', {}, c.title)))))
        : h('p', { class: 'muted' }, p.kind === 'file' ? L`这是一个 ${p.ext.slice(1).toUpperCase()} 文件` : L`整本书在这一页，约 ${words(p.chars)}`),
      h('div', { class: 'row' }, start));
    if (p.chapters) count();
  }
}

// ---------- 一本书 ----------

const showBook = (id) => page(async () => { const [b, s] = await Promise.all([api('GET', `/books/${id}?lang=${contentLang()}`), loadState()]); return { ...b, models: s.models, volumes: isTopic(b) ? s.books.filter((x) => b.source.books.includes(x.id)) : null }; }, (b) => {
  document.title = `${b.title} · ${BRAND}`;
  const { job, lessonList: ls, course } = b;
  const run = active(b), topic = isTopic(b);
  if (topic) openCourse = id;
  const failed = b.source.failed ?? [];
  const next = ls.find((l) => !l.done_at && l.status === 'ready');
  const call = (path) => act(async () => { await api('POST', `/books/${id}/${path}`); route(); });
  const tr = b.translation, titleOf = (l) => tr?.titles?.[l.n - 1] ?? l.title;
  const weeks = course ? Map.groupBy(ls, (l) => Math.ceil(l.n / course.daysPerWeek)) : new Map();

  return [
    h('p', { class: 'small crumb' }, h('a', { href: topic ? '#/courses' : '#/books' }, topic ? L('← 课') : L('← 书'))),
    h('div', { class: 'head cover-head' }, h('button', { class: 'cover', onclick: () => coverDialog(b) }, spine(b), h('span', { class: 'small' }, b.cover ? L('换封面') : L('加封面'))), h('div', { class: 'stack' },
      h('h1', {}, b.title),
      h('p', { class: 'muted num' }, topic ? (b.volumes.length ? L`${b.volumes.length} 本书，共约 ${words(b.tokens)}` : L('还没有书')) : b.chunks ? L`约 ${words(b.tokens)}，分成 ${b.chunks} 段` : b.pages ? L`共 ${b.pages.total} 页` : b.source.url, ls.length > 0 && L`，学完 ${b.lessons.done} / ${ls.length} 节`),
      topic && b.source.intro && h('p', { class: 'intro' }, b.source.intro),
      topic && b.source.goal && h('p', { class: 'intro muted' }, L`学习要求：${b.source.goal}`),
      b.topics.length > 0 && h('p', { class: 'small muted' }, L('用在这些课里：'), b.topics.map((t, i) => [i > 0 && COMMA, h('a', { href: `#/book/${t.id}` }, t.title)])),
      h('div', { class: 'row' }, readingSelect(b),
        next && h('a', { class: 'btn primary', href: `#/book/${id}/lesson/${next.n}` }, b.lessons.done ? L`继续学第 ${next.n} 课` : L`开始学第 ${next.n} 课`),
        b.chunks > 0 && !b.waiting && !run && job?.status !== 'paused' && h('button', { class: ls.length ? '' : 'primary', onclick: () => generateDialog(b) }, ls.length ? L('重新安排课程') : L('安排课程')),
        !topic && (b.pages || b.chunks > 0) && h('a', { class: 'btn', href: `#/book/${id}/read` }, localStorage.getItem(`read:${id}`) ? L('继续阅读原文') : L('阅读原文')),
        (b.chunks > 0 || b.volumes?.some((x) => x.chunks)) && h('a', { class: 'btn', href: `#/book/${id}/ask` }, L('提问')),
        state.speech && heard(id) && h('button', { onclick: () => { resume = heard(id); go(resume.hash); } }, L('继续听')),
        h('a', { class: 'btn', href: `#/book/${id}/marks` }, L('书签和笔记')),
        b.pages?.read === b.pages?.total && b.pages && !(run && job.type === 'scan') && h('a', { class: 'btn', href: `#/book/${id}/page/1` }, L('校对文字')),
        b.pages?.read === b.pages?.total && b.pages && !run && h('button', { onclick: act(() => visionDialog(b)) }, L('用 AI 识别原页')),
        b.lessons.ready > 0 && h('button', { onclick: () => exportDialog(b) }, L('导出讲义')),
        canBackup(b) && h('button', { onclick: () => backupDialog(b) }, L('导出备份')),
        h('button', { onclick: () => (topic ? courseDialog(b) : renameDialog(b)) }, topic ? L('修改信息') : L('改书名')),
        h('button', { class: 'danger', onclick: () => confirmBox(topic ? L('删除这门课？') : L('删除这本书？'), topic ? L`“${b.title}”的课程和所有人的学习记录、笔记会永久删除，无法恢复。里面的书仍然留在书架上。` : L`《${b.title}》的原书、课程和所有人的学习记录、笔记都会永久删除，无法恢复。${b.topics.length ? L`它也会从这些课里移出：${b.topics.map((t) => t.title).join(COMMA)}。` : ''}`, L('永久删除'), async () => { await api('DELETE', `/books/${id}`); go(topic ? '#/courses' : '#/books'); }) }, L('删除'))))),

    h('div', { class: 'stack' },
      topic && courseBooks(b),
      topic && b.waiting > 0 && h('p', { class: 'note' }, L`还有 ${b.waiting} 本书没有读取完成，完成后才能安排课程。`),
      topic && b.changed && !run && h('p', { class: 'note' }, L('课里的书或学习要求有变动，重新安排课程后才会更新。')),
      job && (run || job.status === 'paused') && h('div', { class: 'panel' },
        h('div', { class: 'row between' }, h('p', { class: 'num' }, jobText(job)),
          h('div', { class: 'row' }, run ? h('button', { onclick: call('pause') }, L('暂停')) : h('button', { class: 'primary', onclick: call('resume') }, L('继续')),
            job.type !== 'import' && h('button', { onclick: act(async () => { await api('POST', `/books/${id}/stop`); toast(job.type !== 'generate' ? L('已停止，读好的页都保留') : L('已停止，写好的课都保留')); await refresh(); }) }, L('停止')))),
        bar(job),
        job.type === 'generate' && run && h('p', { class: 'small muted' }, L('可以关掉网页，服务器会接着做。写好的课随时可以先学。'))),
      unread(b) && h('div', { class: 'panel stack' },
        h('p', { class: 'num' }, notStarted(b)),
        h('p', { class: 'small muted' }, L('读取是把每一页变成文字，扫描页会逐页识别，每页大约几秒，不使用 AI 模型。读完才能安排课程；现在就可以看原页。')),
        h('div', {}, h('button', { class: 'primary', onclick: call('read') }, b.pages.read ? L('接着读取') : L('开始读取')))),
      b.pages && run && job.type === 'scan' && h('p', { class: 'small muted' }, L('有文字的页面直接提取，扫描的页面会逐页识别，每页大约几秒。读完就可以安排课程。')),
      run && job.type === 'vision' && h('p', { class: 'small muted' }, L('可以关掉网页，服务器会接着做。已经识别好的页可以先看、先校对。')),
      b.pages?.failed.length > 0 && !run && h('p', { class: 'note' }, L`有 ${b.pages.failed.length} 页 AI 没有识别成功，保留了原来的文字：第 ${b.pages.failed.slice(0, 30).join(COMMA)} 页`),
      b.pages?.low > 0 && !run && h('p', { class: 'note' }, L`有 ${b.pages.low} 页识别把握较低，建议先校对，也可以用 AI 重新识别。图片页和空白页可以忽略。`),
      b.pages?.dirty && !run && h('p', { class: 'note' }, L('页面文字有改动，重新安排课程后才会用到课程里。')),
      job?.status === 'paused' && job.type === 'generate' && b.chunks && h('p', { class: 'small' }, h('button', { class: 'link', onclick: () => generateDialog(b) }, L('改变周期或模型再开始'))),
      job?.status === 'failed' && h('div', { class: 'note bad stack' }, h('p', {}, L`${job.type === 'vision' ? L('AI 识别') : job.type !== 'generate' ? L('导入') : L('生成')}没有完成：${tr(job.error)}`), h('div', {}, h('button', { onclick: call('resume') }, L('接着做')))),
      failed.length > 0 && !run && h('div', { class: 'note stack' },
        h('p', {}, L`有 ${failed.length} 章没有下载成功：${failed.slice(0, 5).map((f) => f.title).join(COMMA)}${failed.length > 5 ? L(' 等') : ''}`),
        h('div', {}, h('button', { onclick: call('reimport') }, L('重试这些章节')))),
      course && !run && (!job || job.status === 'done') && b.lessons.ready < ls.length && h('div', { class: 'note stack' },
        h('p', {}, b.lessons.failed ? L`有 ${b.lessons.failed} 节没有写成功，可以再试一次。` : L`目前写好 ${b.lessons.ready} 节，还有 ${ls.length - b.lessons.ready} 节没有写。`),
        h('div', {}, h('button', { onclick: act(async () => { const { weeks: w, daysPerWeek, minutes, modelId, writeModelId } = course; if ([modelId, writeModelId].some((m) => m && !state.models.some((x) => x.id === m))) { generateDialog(b); return; } await api('POST', `/books/${id}/generate`, { weeks: w, daysPerWeek, minutes, modelId, writeModelId, lessons: null }); route(); }) }, L('写完剩下的课')))),
      course && h('div', { class: 'panel stack' }, h('div', { class: 'row between' }, h('h2', {}, topic ? L('这门课讲什么') : L('这本书讲什么')), langPicker('contentLang', L('讲义语言'))), tr && courseTranslation(id, tr), h('p', {}, tr?.overview ?? course.overview), h('ul', {}, (tr?.themes ?? course.themes).map((t) => h('li', {}, t))),
        ls.length < course.wanted && h('p', { class: 'small muted' }, L`你选的周期可以排 ${course.wanted} 节，${topic ? L('这些书') : L('这本书')}的内容只够 ${ls.length} 节。`))),

    [...weeks].map(([w, list]) => h('section', { class: 'week' }, h('h2', {}, L`第 ${w} 周`), h('ol', { class: 'lessons' }, list.map((l) => {
      const label = l.done_at ? L('已学完') : { ready: L('可以学了'), writing: L('正在写…'), failed: L('没写成功'), pending: L('还没写') }[l.status];
      const kids = [h('span', { class: 'num muted' }, pad(l.n)), h('span', {}, titleOf(l)), h('span', { class: `small ${l.status === 'failed' ? 'danger' : 'muted'}` }, label)];
      return h('li', {}, l.status === 'ready' ? h('a', { href: `#/book/${id}/lesson/${l.n}`, class: l === next ? 'next' : '' }, kids) : h('div', { class: 'off' }, kids));
    })))),
  ];
}, { busy: (b) => active(b) || !!b.volumes?.some(active) || b.translation?.working > 0 });

/** 导出时选格式：choices 是选项，note(f) 是对所选格式的说明。 */
function exportFormats() {
  const NOTE = { pdf: L('适合打印，在电脑和平板上看'), epub: L('字可以调大小，适合手机和电子书阅读器'), md: L('纯文字，方便再编辑') };
  const radio = (value, label, on) => h('label', {}, h('input', { type: 'radio', name: 'format', value, checked: on }), h('span', {}, label));
  const note = h('p', { class: 'small muted' }, NOTE.pdf);
  return { node: h('fieldset', {}, h('legend', {}, L('格式')), h('div', { class: 'choices' }, radio('pdf', 'PDF', true), radio('epub', L('EPUB 电子书'), false), radio('md', 'Markdown', false)), note), draw: (format) => { note.textContent = NOTE[format]; } };
}
function download(href) {
  const a = h('a', { href, download: '' });
  document.body.append(a); a.click(); a.remove();
}
/** 导出一次提问的问题和回答。 */
function askExportDialog(id, thread) {
  const formats = exportFormats();
  const form = h('form', { onchange: () => formats.draw(new FormData(form).get('format')), onsubmit: act(async () => {
    const f = new FormData(form);
    download(`/api${askApi(id)}/${thread}/export?${new URLSearchParams({ format: f.get('format'), lang, ...(f.get('full') && { full: '1' }) })}`);
    toast(L('已开始下载'));
    d.close();
  }) }, formats.node,
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'full' }), h('span', {}, L('附上引用的整段原文'), h('span', { class: 'small muted block' }, L('不选时只列出书名、页码和开头一句')))),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('导出')), cancel()));
  const d = dialog(L('导出问答'), form);
}

/** 导出写好的讲义：PDF、EPUB 电子书或 Markdown，可以选语言。 */
function exportDialog(b) {
  const langs = [['', L('简体中文（原稿）')], ...Object.entries(LANGS).filter(([k]) => k !== 'zh').map(([k, [x]]) => [k, x])];
  const formats = exportFormats();
  const lang = h('select', { name: 'lang' }, langs.map(([k, x]) => h('option', { value: k, selected: k === contentLang() }, x)));
  const status = h('p', { class: 'small muted', role: 'status' });
  const form = h('form', { onchange: draw, onsubmit: act(async () => {
    const f = new FormData(form), q = new URLSearchParams({ format: f.get('format'), ...(f.get('lang') ? { lang: f.get('lang') } : {}), ...(f.get('figures') ? {} : { figures: '0' }) });
    download(`/api/books/${b.id}/export?${q}`);
    toast(f.get('format') === 'md' ? L('已开始下载') : L('正在生成，好了会自动下载，课多时要等一会儿'));
    d.close();
  }) },
    formats.node,
    h('label', {}, h('span', {}, L('讲义语言')), lang),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'figures', checked: true }), h('span', {}, L('放入原书插图'))),
    status,
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('导出')), cancel()));
  const d = dialog(L('导出讲义'), form);
  let asked = 0;
  async function draw() {
    const f = new FormData(form), k = f.get('lang'), mine = ++asked;
    form.querySelector('[name=figures]').closest('label').hidden = f.get('format') === 'md';
    formats.draw(f.get('format'));
    const head = L`只导出写好的 ${b.lessons.ready} 节课。`;
    status.textContent = head;
    if (!k) return;
    const x = (await api('GET', `/books/${b.id}?lang=${k}`).catch(() => null))?.translation;
    if (mine !== asked || !x) return;
    status.textContent = head + (x.done >= x.total ? '' : x.done ? L`已经翻译 ${x.done} / ${x.total} 节，没翻译的导出中文原稿。` : L('这种语言还没有翻译，导出的是中文原稿。可以先在课程页选“讲义语言”翻译。'));
  }
  draw();
}

// ---------- 讲义和原文的翻译 ----------

const contentLang = () => localStorage.getItem('contentLang') ?? (lang === 'en' ? 'en' : '');
const sourceLang = () => localStorage.getItem('sourceLang') ?? '';
/** 选择看原来的内容还是某种语言的译文。讲义的原稿是简体中文。 */
const langPicker = (key, label) => h('label', { class: 'sort' }, h('span', {}, label), h('select', { onchange: (e) => { localStorage.setItem(key, e.target.value); refresh(); } },
  h('option', { value: '' }, key === 'contentLang' ? L('简体中文（原稿）') : L('原文')), Object.entries(LANGS).filter(([k]) => key !== 'contentLang' || k !== 'zh').map(([k, [x]]) => h('option', { value: k, selected: k === (key === 'contentLang' ? contentLang() : sourceLang()) }, x))));
const translating = (t) => ['queued', 'running'].includes(t?.status);
const modelSelect = () => h('select', { 'aria-label': L('用哪个模型'), onchange: (e) => localStorage.setItem('translateModel', e.target.value) }, state.models.map((m) => h('option', { value: m.id, selected: m.id === localStorage.getItem('translateModel') }, m.name)));
/** 开始翻译的按钮，有几个模型时可以选。 */
function translateButton(book, body, label, cls = 'primary') {
  if (!state.models.length) return h('p', {}, L('还没有设置 AI 模型，请先'), h('a', { href: '#/models' }, L('添加一个模型')), L('。'));
  const model = modelSelect();
  return h('div', { class: 'row translate' }, state.models.length > 1 && model, h('button', { class: cls, onclick: act(async () => { await api('POST', `/books/${book}/translate`, { ...body, modelId: model.value }); await refresh(); }) }, label));
}
const stopTranslate = (book) => h('button', { onclick: act(async () => { await api('DELETE', `/books/${book}/translate`); await refresh(); }) }, L('停止翻译'));

/** 一节课或一页原文：还没有译文时显示翻译按钮或进度。 */
function translationBox(book, place, n, lang, t) {
  if (!lang) return null;
  const name = LANGS[lang][0], body = { place, n, lang };
  if (t?.status === 'done') return h('div', { class: 'small muted row' }, L`AI 翻译成${name}，可能有不准确的地方。`, h('button', { class: 'link small', onclick: () => { const d = dialog(L('重新翻译？'), h('p', {}, L('现在的译文会被新的代替。')), translateButton(book, { ...body, force: true }, L('重新翻译')), h('div', {}, cancel())); d.querySelector('.translate button')?.addEventListener('click', () => setTimeout(() => d.close())); } }, L('重新翻译')));
  return h('div', { class: `note stack ${t?.status === 'failed' ? 'bad' : ''}` },
    translating(t) ? [h('p', {}, t.status === 'queued' ? L('翻译排队中，下面先显示原来的内容。') : L`正在翻译成${name}，通常要一两分钟。下面先显示原来的内容。`), h('div', {}, stopTranslate(book))]
      : [h('p', {}, t?.status === 'failed' ? L`翻译没有完成：${tr(t.error)}` : place === 'lesson' ? L`这节课还没有翻译成${name}。` : L`这一页还没有翻译成${name}。`), translateButton(book, body, t?.status === 'failed' ? L('重试') : L('翻译'))]);
}

/** 整套课程的翻译：目录和所有写好的课。 */
function courseTranslation(id, t) {
  const name = LANGS[t.lang][0], done = t.done === t.total && t.overview;
  if (done) return h('p', { class: 'small muted' }, L`已全部翻译成${name}，由 AI 翻译，可能有不准确的地方。`);
  return h('div', { class: 'note stack' }, h('p', { class: 'num' }, L`已翻译成${name}：${t.done} / ${t.total} 节${t.failed ? L`，${t.failed} 项没有成功` : ''}${t.working ? L('，正在翻译') : ''}。`),
    t.failed > 0 && t.error && h('p', { class: 'small' }, tr(t.error)),
    t.working ? h('div', {}, stopTranslate(id)) : h('div', { class: 'stack' }, h('p', { class: 'small' }, L('也可以打开某一节课，只翻译那一节。')), translateButton(id, { place: 'all', lang: t.lang }, t.done || t.failed ? L('翻译剩下的') : L('全部翻译'))));
}

/** 换封面：上传、用原书的某一页、用课里某本书的封面，或不用图片。 */
function coverDialog(b) {
  const topic = isTopic(b), url = `/books/${b.id}/cover`;
  const done = async () => { d.close(); toast(L('封面已更新')); await refresh(); };
  const choose = (body) => act(async () => { await api('PUT', url, body); await done(); });
  const input = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: async () => {
    const [f] = input.files;
    input.value = '';
    if (!f) return;
    up.disabled = true;
    try { const file = await prepare(f, true); await api('POST', `${url}?name=cover.jpg`, file); await done(); } catch (e) { if (!e.auth) toast(e.message); } finally { up.disabled = false; }
  } });
  const up = h('button', { class: 'primary', onclick: () => input.click() }, L('上传图片'));
  const withCover = topic ? inOrder(b, b.volumes).filter((x) => x.cover) : [];
  const d = dialog(topic ? L('课的封面') : L('书的封面'),
    b.cover && h('img', { class: 'cover-now', src: coverUrl(b), alt: L('现在的封面') }),
    !b.cover && h('p', { class: 'muted' }, topic ? L('还没有封面。可以上传一张图片。') : L('没有在原书里找到封面。可以上传一张图片。')),
    h('div', { class: 'row' }, up, input,
      !topic && b.cover?.kind !== 'auto' && (b.pages || /\.epub$/i.test(b.source.name ?? b.source.url ?? '')) && h('button', { onclick: choose({ kind: 'auto' }) }, L('用原书自带的封面')),
      topic && b.cover?.kind === 'upload' && withCover.length > 0 && h('button', { onclick: choose({ kind: 'auto' }) }, L('用第一本书的封面')),
      b.cover && h('button', { onclick: choose({ kind: 'none' }) }, L('不用图片'))),
    b.pages && pageCover(),
    withCover.length > 0 && h('div', { class: 'stack' }, h('h3', {}, L('用课里某本书的封面')), h('div', { class: 'covers' }, withCover.map((x) => h('button', { title: x.title, 'aria-label': L`用《${x.title}》的封面`, 'aria-pressed': String(b.cover?.kind !== 'upload' && b.cover?.book === x.id), onclick: choose({ kind: 'book', book: x.id }) }, h('img', { src: coverUrl(x), alt: '', loading: 'lazy' }))))),
    h('div', {}, h('button', { onclick: () => d.close() }, L('关闭'))));

  function pageCover() {
    const n = h('input', { type: 'number', min: 1, max: b.pages.total, value: 1, required: true, class: 'page-no', 'aria-label': L('第几页') });
    const img = h('img', { class: 'cover-now', alt: L('这一页的样子'), hidden: true });
    n.addEventListener('input', () => { img.hidden = !n.value || !n.checkValidity(); if (!img.hidden) img.src = `/api/books/${b.id}/pages/${Number(n.value)}/image`; });
    return h('form', { class: 'stack', onsubmit: act(async () => { await api('PUT', url, { kind: 'page', n: Number(n.value) }); await done(); }) },
      h('h3', {}, L('用书里的某一页')), h('div', { class: 'row' }, L('第'), n, h('span', { class: 'muted num' }, L`/ ${b.pages.total} 页`), h('button', { type: 'submit' }, L('用这一页'))), img);
  }
}

function renameDialog(b) {
  const input = h('input', { value: b.title, required: true, maxlength: 200 });
  const d = dialog(L('改书名'), h('form', { onsubmit: act(async () => { await api('PATCH', `/books/${b.id}`, { title: input.value }); d.close(); route(); }) },
    h('label', {}, h('span', {}, L('书名')), input), h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('保存')), cancel())));
}

const PERIODS = [[1, L('1 周')], [2, L('2 周')], [4, L('1 个月')], [8, L('2 个月')], [13, L('3 个月')], [26, L('半年')]];

function generateDialog(b) {
  const { models, speed } = state;
  if (!models.length) { dialog(L('先添加一个模型'), h('p', {}, L('课程由 AI 模型生成。可以用家里服务器上的模型，也可以用在线服务。')), h('div', { class: 'row' }, h('a', { class: 'btn primary', href: '#/models' }, L('去添加')), cancel())); return; }
  const c = b.course ?? { weeks: 4, daysPerWeek: 5, minutes: 30 };
  const custom = !PERIODS.some(([w]) => w === c.weeks);
  const num = (name, value, min, max) => h('input', { type: 'number', name, value, min, max, required: true });
  const radio = (name, value, label, on) => h('label', {}, h('input', { type: 'radio', name, value, checked: on }), h('span', {}, label));
  const pick = (name, sel, extra) => h('select', { name }, extra && h('option', { value: '' }, extra), models.map((m) => h('option', { value: m.id, selected: m.id === sel }, m.name)));
  const info = h('p', { class: 'num' });
  const weeksInput = num('customWeeks', c.weeks, 1, 52);
  const form = h('form', { oninput: refresh, onsubmit: act(async () => {
    const v = read();
    await api('POST', `/books/${b.id}/generate`, v);
    d.close();
    route();
  }) },
    h('fieldset', {}, h('legend', {}, L('多久学完')), h('div', { class: 'choices' }, PERIODS.map(([w, t]) => radio('weeks', w, t, w === c.weeks)), radio('weeks', 'custom', L('自定义'), custom))),
    h('label', { id: 'custom-weeks' }, h('span', {}, L('几周')), weeksInput),
    h('div', { class: 'cols' },
      h('label', {}, h('span', {}, L('每周几节')), num('daysPerWeek', c.daysPerWeek, 1, 7)),
      h('label', {}, h('span', {}, L('每节几分钟')), num('minutes', c.minutes, 10, 120))),
    h('div', { class: 'cols' },
      h('label', {}, h('span', {}, L('用哪个模型')), pick('modelId', c.modelId)),
      models.length > 1 && h('label', {}, h('span', {}, L('写课用的模型')), pick('writeModelId', c.writeModelId, L('同上')))),
    h('fieldset', {}, h('legend', {}, L('先写多少')), h('div', { class: 'choices' }, radio('lessons', 'all', L('写完整本'), true), radio('lessons', '3', L('先写 3 节看看'), false))),
    info,
    h('p', { class: 'small muted' }, L('使用在线模型时，书的内容会发送给该服务商，并按用量收费。')),
    b.course && h('p', { class: 'note' }, L('重新安排后，内容有变化的课会重写，所有人在这些课上的“已学完”记录也会清除。读书的结果会重复利用。')),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('开始生成')), cancel()));
  const d = dialog(L('安排课程'), form);

  function read() {
    const f = new FormData(form);
    return { weeks: Number(f.get('weeks') === 'custom' ? f.get('customWeeks') : f.get('weeks')), daysPerWeek: Number(f.get('daysPerWeek')), minutes: Number(f.get('minutes')), lessons: f.get('lessons') === 'all' ? null : Number(f.get('lessons')), modelId: f.get('modelId'), writeModelId: f.get('writeModelId') || null };
  }
  function refresh() {
    const v = read();
    const isCustom = new FormData(form).get('weeks') === 'custom';
    form.querySelector('#custom-weeks').hidden = !isCustom;
    weeksInput.disabled = !isCustom;
    const want = v.weeks * v.daysPerWeek, total = Math.min(want, b.chunks);
    const x = speed[`extract:${v.modelId}`], l = speed[`lesson:${v.writeModelId ?? v.modelId}`] ?? (x && x * 12);
    const read1 = b.course ? 0 : b.chunks;
    info.textContent = L`共 ${want} 节课，每节约讲原书 ${words(Math.round(b.tokens / total))}。`
      + (want > b.chunks ? L`${isTopic(b) ? L('这些书') : L('这本书')}的内容最多够 ${b.chunks} 节。` : '')
      + (x && l ? L`生成大约需要 ${duration(read1 * x + Math.min(v.lessons ?? Infinity, total) * l)}。` : L('第一次使用这个模型，开始后会显示预计时间。'));
  }
  refresh();
}

// ---------- 读一节课 ----------

function build(node, cite) {
  if (typeof node === 'string') return node;
  const [tag, props, ...kids] = node;
  if (tag === 'cite') return h('button', { class: 'cite', title: L('查看原文'), 'aria-label': L`查看原文 ${props.id}`, onclick: () => cite(props.id) }, L`原文 ${Number(props.id.slice(1))}`);
  if (tag === 'a') return h('a', { href: props.href, target: '_blank', rel: 'noreferrer' }, kids);
  return h(tag, props, kids.map((k) => build(k, cite)));
}

/** 原页上截下来的图。 */
const figureUrl = (book, f) => `/api/books/${book}/pages/${f.page}/figure/${f.spec}`;
const figure = (book, f) => h('figure', {}, h('a', { href: figureUrl(book, f), target: '_blank', title: L('打开大图') }, h('img', { src: figureUrl(book, f), alt: f.caption || L('原书插图'), loading: 'lazy' })), f.caption && h('figcaption', {}, f.caption));
const tableBox = (rows) => h('table', {}, h('thead', {}, h('tr', {}, rows[0].map((c) => h('th', {}, c)))), h('tbody', {}, rows.slice(1).map((r) => h('tr', {}, r.map((c) => h('td', {}, c))))));
const sourceText = (book, text) => h('div', { class: 'source' }, withTables(text.replace(/^【.*】\n/gm, '').split('\n')).map(({ line: l, rows }) => { if (rows) return tableBox(rows); const f = parseFigure(l); return f ? figure(book, f) : h('div', {}, l); }));

const showLesson = (id, n, mark) => page(async () => { const [l] = await Promise.all([api('GET', `/books/${id}/lessons/${n}?lang=${contentLang()}`), state.models.length || loadState()]); return l; }, (l) => {
  const t = l.translation, done = t?.status === 'done', title = done ? t.title : l.title;
  document.title = L`第 ${l.n} 课 ${title} · ${BRAND}`;
  const showSource = async (cid) => {
    try { const c = await api('GET', `/books/${id}/chunks/${cid}`); dialog(L`原文：${c.chapters.join(COMMA)}`, sourceText(c.book, c.text), h('div', { class: 'row' }, h('button', { onclick: act(async () => { const w = await api('GET', `/books/${id}/locate/${cid}`); go(`#/book/${w.book}/read/${w.n}`); }) }, L('在原书中打开')), h('button', { onclick: (e) => e.currentTarget.closest('dialog').close() }, L('关闭')))); }
    catch (e) { if (!e.auth) toast(e.message); }
  };
  const text = (s) => inline(s).map((k) => build(k, showSource));
  const changed = l.audit.filter((x) => x.kind !== PASSED);
  const link = (k, label) => k >= 1 && k <= l.total && h('a', { class: 'btn', href: `#/book/${id}/lesson/${k}` }, label);
  const finish = (done) => act(async () => {
    await api('PUT', `/books/${id}/lessons/${n}`, { done });
    if (done) go(l.n < l.total ? `#/book/${id}/lesson/${l.n + 1}` : `#/book/${id}`); else route();
  });
  const place = { book: id, place: 'lesson', n: l.n, marks: l.marks, lang: contentLang() || 'zh', next: l.n < l.total ? `#/book/${id}/lesson/${l.n + 1}` : null, title, bookTitle: l.bookTitle };
  here = place;
  return [
    h('p', { class: 'small crumb' }, h('a', { href: `#/book/${id}` }, `← ${l.bookTitle}`)),
    h('div', { class: 'head' }, h('p', { class: 'muted num' }, L`第 ${Math.ceil(l.n / l.daysPerWeek)} 周，第 ${l.n} / ${l.total} 课`), h('h1', {}, title), l.md && h('div', { class: 'row between' }, placeTools(place), langPicker('contentLang', L('讲义语言')))),
    l.md && translationBox(id, 'lesson', l.n, contentLang(), t),
    l.md ? annotated(place, h('article', { class: 'prose' }, parseMd(done ? t.text : l.md).map((x) => build(x, showSource))))
      : h('p', { class: 'note' }, l.status === 'failed' ? L('这节课没有写成功，可以回到书的页面再试一次。') : L('这节课还没写好，写好后会自动显示。')),
    l.md && h('div', { class: 'stack' },
      l.figures.length > 0 && h('details', { class: 'panel figures', open: true }, h('summary', {}, L`本课涉及的原书插图（${l.figures.length}）`), l.figures.map((f) => figure(f.book, f))),
      h('details', { class: 'panel' }, h('summary', {}, L`本课依据的原文（${l.sources.length} 段）`),
        h('div', { class: 'row' }, l.sources.map((s) => h('button', { onclick: () => showSource(s.id) }, `${Number(s.id.slice(1))}. ${s.chapters.join(COMMA).slice(0, 30)}`)))),
      h('details', { class: 'panel' }, h('summary', {}, L`核查记录：检查了 ${l.audit.length} 处说法，改动 ${changed.filter((x) => x.kind !== UNSURE).length} 处，${changed.filter((x) => x.kind === UNSURE).length} 处未能核实`),
        changed.map((x) => h('div', { class: 'audit small' }, h('div', {}, h('span', { class: 'tag' }, tr(x.kind))), h('p', {}, L('原稿：'), text(x.before), x.ids.map((c) => build(['cite', { id: c }], showSource))), x.after && h('p', {}, L('改为：'), text(x.after)), x.note && h('p', { class: 'muted' }, tr(x.note)), x.evidence?.length > 0 && h('p', { class: 'muted' }, L`依据：${x.evidence.join(' / ')}`)))),
      h('div', { class: 'row between' }, h('div', { class: 'row' }, link(l.n - 1, L('上一课')), link(l.n + 1, L('下一课'))),
        l.done_at ? h('button', { onclick: finish(false) }, L('标为没学完')) : h('button', { class: 'primary', onclick: finish(true) }, l.n < l.total ? L('学完了，下一课') : L('学完了')))),
  ];
}, { reading: true, busy: (l) => !l.md || explaining(l) || translating(l.translation), shown: () => showMark(mark) });

// ---------- 阅读原文 ----------

const lastRead = (id) => Number(localStorage.getItem(`read:${id}`)) || 1;

const showRead = (id, n, mark) => page(async () => { const [p] = await Promise.all([api('GET', `/books/${id}/read/${n}?lang=${sourceLang()}`), state.models.length || loadState()]); return p; }, (p) => {
  const t = p.translation, done = t?.status === 'done', blocks = done ? t.blocks : p.blocks;
  document.title = `${tr(p.label)} · ${p.title}`;
  localStorage.setItem(`read:${id}`, p.n);
  const paged = p.unit === String.fromCharCode(0x9875), asImage = paged && (!p.blocks || localStorage.getItem('readAs') === 'image');
  const place = { book: id, place: 'source', n: p.n, marks: p.marks, lang: sourceLang(), next: asImage ? undefined : p.n < p.total ? `#/book/${id}/read/${p.n + 1}` : null, title: tr(p.label), bookTitle: p.title, blank: !!p.blocks && !p.blocks.length };
  here = place;
  const nav = (top) => {
    const to = (k, label, cls) => h(k < 1 || k > p.total ? 'button' : 'a', { class: `btn ${cls}`, href: `#/book/${id}/read/${k}`, disabled: k < 1 || k > p.total }, label);
    const jump = h('input', { type: 'number', min: 1, max: p.total, value: p.n, 'aria-label': paged ? L('跳到第几页') : L('跳到第几段'), onchange: () => { const k = Number(jump.value); if (Number.isInteger(k) && k >= 1 && k <= p.total) go(`#/book/${id}/read/${k}`); } });
    return h('div', { class: 'row pager' }, to(p.n - 1, paged ? L('上一页') : L('上一段'), ''), jump, h('span', { class: 'muted num' }, paged ? L`/ ${p.total} 页` : L`/ ${p.total} 段`), to(p.n + 1, paged ? L('下一页') : L('下一段'), top ? '' : 'primary'));
  };
  const as = (v, label) => h('label', {}, h('input', { type: 'radio', name: 'as', checked: asImage === (v === 'image'), disabled: v === 'text' && !p.blocks, onchange: () => { localStorage.setItem('readAs', v); route(); } }), h('span', {}, label));
  return [
    h('p', { class: 'small crumb' }, h('a', { href: `#/book/${id}` }, `← ${p.title}`)),
    h('div', { class: 'stack head' },
      p.chapter && h('h1', {}, p.chapter),
      h('div', { class: 'row between' }, nav(true), h('button', { onclick: act(() => contentsDialog(id, p.n)) }, L('目录'))),
      h('div', { class: 'row between' }, h('div', { class: 'row' }, placeTools(place), !asImage && langPicker('sourceLang', L('语言')), paged && p.blocks && h('a', { class: 'btn', href: `#/book/${id}/page/${p.n}` }, L('校对'))), paged && h('div', { class: 'choices', role: 'group', 'aria-label': L('显示方式') }, as('text', L('文字')), as('image', L('原页'))))),
    paged && !p.blocks && h('p', { class: 'note' }, L('这一页还没有读取，只能看原页。开始读取后，可以选择文字来加书签、写笔记和精讲。')),
    !asImage && p.blocks?.length > 0 && translationBox(id, 'source', p.n, sourceLang(), t),
    asImage ? [h('a', { class: 'scan', href: `/api/books/${id}/pages/${p.n}/image`, target: '_blank', title: L('打开大图') }, h('img', { src: `/api/books/${id}/pages/${p.n}/image`, alt: L`第 ${p.n} 页` })), cards(place, p.marks)]
      : blocks.length ? annotated(place, h('article', { class: 'prose original' }, blocks.map((b, i) => (b.heading ? !(i === 0 && b.text === p.chapter) && h('h2', {}, b.text) : b.figure ? figure(id, { ...b.figure, caption: b.text }) : b.rows ? tableBox(b.rows) : h('p', {}, b.text)))))
        : [h('p', { class: 'muted' }, L('这一页没有文字，可以切换到“原页”查看。')), cards(place, p.marks)],
    h('div', { class: 'foot' }, nav(false)),
  ];
}, { reading: true, busy: (p) => explaining(p) || translating(p.translation), shown: () => showMark(mark) });

async function contentsDialog(id, n) {
  const list = await api('GET', `/books/${id}/contents`);
  const here = list.findLast((c) => c.n <= n);
  const d = dialog(L('目录'), list.length ? h('ul', { class: 'files contents' }, list.map((c) => h('li', { class: c === here ? 'here' : '' }, h('a', { href: `#/book/${id}/read/${c.n}`, onclick: () => d.close() }, c.title), h('span', { class: 'small muted num no' }, c.n))))
    : h('p', { class: 'muted' }, L('这本书没有识别出目录。读取完成后可能会有，也可以直接输入页码跳转。')), h('div', {}, h('button', { onclick: () => d.close() }, L('关闭'))));
  d.querySelector('.here')?.scrollIntoView({ block: 'center' });
}

// ---------- 书签、笔记和精讲 ----------
// place：{ book, place: 'lesson' | 'source', n, marks }，正在看的那一课或那一页

const KIND = { bookmark: L('书签'), note: L('笔记'), explain: L('精讲') };
const explaining = (x) => x.marks.some((m) => m.status === 'running');
const opened = new Set(); // 展开的精讲，刷新后保持
let tools = null; // 选中文字后出现的工具条

const addMark = async (p, body) => { const r = await api('POST', `/books/${p.book}/marks`, { place: p.place, n: p.n, ...body }); await refresh(); return r; };
const quoteBox = (q) => q && h('blockquote', { class: 'quote' }, q);

/** 整课（页）的书签和笔记按钮。 */
function placeTools(p) {
  const mark = p.marks.find((m) => m.kind === 'bookmark' && !m.quote);
  return h('div', { class: 'row' },
    h('button', { 'aria-pressed': String(!!mark), class: mark ? 'on' : '', onclick: act(async () => { if (mark) { await api('DELETE', `/books/${p.book}/marks/${mark.id}`); await refresh(); } else { await addMark(p, { kind: 'bookmark' }); toast(p.place === 'lesson' ? L('已给这节课加书签') : L('已给这里加书签')); } }) }, mark ? L('★ 已加书签') : L('☆ 加书签')),
    h('button', { onclick: () => noteDialog(p) }, L('写笔记')),
    h('a', { class: 'btn', href: `#/book/${p.book}/ask` }, L('提问')),
    state.speech && p.next !== undefined && h('button', { onclick: () => listen() }, L('朗读')));
}

function noteDialog(p, sel, m) {
  const text = h('textarea', { name: 'text', rows: 7, required: true, maxlength: 20000, value: m?.text ?? '', 'aria-label': L('笔记内容'), placeholder: L('写下笔记或心得') });
  const d = dialog(m ? L('修改笔记') : L('写笔记'), quoteBox(m?.quote ?? sel?.quote), h('form', { onsubmit: act(async () => {
    if (m) { await api('PUT', `/books/${p.book}/marks/${m.id}`, { text: text.value }); await refresh(); } else await addMark(p, { kind: 'note', text: text.value, ...sel });
    d.close();
  }) }, text, h('p', { class: 'small muted' }, L('只有你自己能看到。')), h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('保存')), cancel())));
  text.focus();
}

async function explainDialog(p, sel, m) {
  const { models } = await loadState();
  if (!models.length) { dialog(L('精讲'), h('p', {}, L('还没有设置 AI 模型，请先'), h('a', { href: '#/models' }, L('添加一个模型')), L('。')), h('div', {}, h('button', { onclick: (e) => e.currentTarget.closest('dialog').close() }, L('关闭')))); return; }
  const last = m?.model ?? localStorage.getItem('explainModel');
  const model = h('select', { name: 'model' }, models.map((x) => h('option', { value: x.id, selected: x.id === last }, x.name)));
  const write = h('select', { name: 'lang' }, Object.entries(LANGS).map(([k, [x]]) => h('option', { value: k, selected: k === (p.lang || (lang === 'zh' ? 'zh' : lang)) }, x)));
  const d = dialog(L('精讲这段话'), quoteBox(m?.quote ?? sel.quote), h('form', { onsubmit: act(async (f) => {
    localStorage.setItem('explainModel', model.value);
    if (m) { await api('POST', `/books/${p.book}/marks/${m.id}/retry`, { modelId: model.value }); opened.add(m.id); await refresh(); } else { const r = await addMark(p, { kind: 'explain', ask: f.elements.ask.value, modelId: model.value, lang: write.value, ...sel }); opened.add(r.id); await refresh(); }
    d.close();
    toast(L('正在精讲，写好后会显示在这段话下面'));
  }) },
    !m && h('label', {}, h('span', {}, L('特别想弄懂什么（可不填）')), h('input', { name: 'ask', maxlength: 500, placeholder: L('例如：为什么会这样？能举个例子吗？') })),
    h('div', { class: 'cols' }, h('label', {}, h('span', {}, L('用哪个模型')), model), !m && h('label', {}, h('span', {}, L('用什么语言讲')), write)),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, m ? L('重新精讲') : L('开始精讲')), cancel())));
}

const removeMark = (p, m) => {
  const del = async () => { await api('DELETE', `/books/${p.book}/marks/${m.id}`); await refresh(); };
  return m.kind === 'bookmark' ? act(del) : () => confirmBox(L`删除这条${KIND[m.kind]}？`, L('删除后无法恢复。'), L('删除'), del);
};

/** 一条记录的内容，插在正文里，也用在“书签和笔记”页。 */
function markCard(p, m) {
  const tag = h('span', { class: 'tag' }, KIND[m.kind]);
  const btn = (label, fn) => h('button', { class: 'link small', onclick: fn }, label);
  if (m.kind === 'bookmark') return h('div', { class: 'ann row', id: `mark-${m.id}` }, tag, btn(L('删除'), removeMark(p, m)));
  if (m.kind === 'note') return h('div', { class: 'ann', id: `mark-${m.id}` }, h('div', { class: 'row' }, tag, btn(L('修改'), () => noteDialog(p, null, m)), btn(L('删除'), removeMark(p, m))), h('div', { class: 'own' }, m.text));
  const state = { running: L('正在写，通常要一两分钟…'), failed: L('没有写成功') }[m.status];
  const det = h('details', { class: 'ann', id: `mark-${m.id}`, open: opened.has(m.id) || m.status !== 'done', ontoggle: () => { if (det.open) opened.add(m.id); else opened.delete(m.id); } },
    h('summary', {}, tag, ' ', h('span', { class: 'small muted' }, state ?? (m.ask ? L`问：${m.ask}` : L('点开查看')))),
    m.status === 'failed' && h('p', { class: 'small danger' }, tr(m.error)),
    m.status === 'done' && h('div', { class: 'answer' }, parseMd(m.text).map((x) => build(x, () => {}))),
    h('div', { class: 'row' }, m.status !== 'running' && btn(m.status === 'failed' ? L('重试') : L('重新精讲'), act(() => explainDialog(p, null, m))), btn(m.status === 'running' ? L('取消') : L('删除'), m.status === 'running' ? act(async () => { await api('DELETE', `/books/${p.book}/marks/${m.id}`); await refresh(); }) : removeMark(p, m))));
  return det;
}

/** 不能显示在正文里的记录：整页的笔记，以及正文有改动、找不到原句的。 */
const cards = (p, list) => { list = list.filter((m) => m.kind !== 'bookmark' || m.quote); return list.length > 0 && h('section', { class: 'stack loose' }, h('h2', {}, L('笔记')), list.map((m) => h('div', {}, quoteBox(m.quote), markCard(p, m)))); };

/** 在正文里标出记录，并让用户可以选择文字。 */
function annotated(p, root) {
  root.classList.add('readable');
  const lost = paint(root, p.marks.filter((m) => m.quote), (m) => markCard(p, m));
  root.addEventListener('click', (e) => { const m = getSelection().isCollapsed && e.target.closest('mark'); if (m) showMark(m.dataset.mark); });
  tools = { root, place: p };
  return [h('p', { class: 'small muted tip' }, L('选中一句或一段文字，可以加书签、写笔记或让 AI 精讲。')), root, cards(p, [...p.marks.filter((m) => !m.quote), ...lost])];
}

function showMark(id) {
  const el = id && (document.getElementById(`mark-${id}`) ?? document.querySelector(`[data-mark="${CSS.escape(id)}"]`));
  if (!el) return;
  if (el.tagName === 'DETAILS') el.open = true;
  (document.querySelector(`[data-mark="${CSS.escape(id)}"]`) ?? el).scrollIntoView({ block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1600);
}

const $tools = h('div', { id: 'tools', role: 'toolbar', 'aria-label': L('选中的文字'), hidden: true });
document.body.append($tools);
const hideTools = () => { $tools.hidden = true; };
let toolTimer;
document.addEventListener('selectionchange', () => { clearTimeout(toolTimer); toolTimer = setTimeout(drawTools, 250); });
function drawTools() {
  const s = tools?.root.isConnected && !document.querySelector('dialog') && selected(tools.root);
  if (!s) return hideTools();
  const at = getSelection().getRangeAt(0).cloneRange();
  const { start, quote, rect } = s, p = tools.place, sel = { start, quote };
  const use = (label, fn) => h('button', { onpointerdown: (e) => e.preventDefault(), onclick: act(async () => {
    if (quote.length > 3000) throw new Error(L('选择的文字太长，最多 3000 字'));
    getSelection().removeAllRanges();
    hideTools();
    await fn();
  }) }, label);
  $tools.replaceChildren(use(L('加书签'), async () => { await addMark(p, { kind: 'bookmark', ...sel }); toast(L('已加书签')); }), use(L('写笔记'), () => noteDialog(p, sel)), use(L('精讲'), () => explainDialog(p, sel)), state.speech && p.next !== undefined ? use(L('从这里读'), () => listen(at)) : '');
  $tools.hidden = false;
  if (matchMedia('(pointer: coarse)').matches) { $tools.style.left = $tools.style.top = ''; return; } // 触屏固定在底部，不挡系统菜单
  const w = $tools.offsetWidth, t = $tools.offsetHeight, below = rect.bottom + 8;
  $tools.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, rect.left + rect.width / 2 - w / 2))}px`;
  $tools.style.top = `${below + t < innerHeight ? below : Math.max(8, rect.top - t - 8)}px`;
}
addEventListener('scroll', () => { if (!$tools.hidden) drawTools(); }, { passive: true });

// ---------- 对书和课提问 ----------

const drafts = { get: (k) => sessionStorage.getItem(`ask:${k}`) ?? '', set: (k, v) => sessionStorage.setItem(`ask:${k}`, v) };

// id 为 null 时是首页的提问，可以自己选书
const askApi = (id) => (id ? `/books/${id}/asks` : '/asks');
const askHash = (id) => (id ? `#/book/${id}/ask` : '#/ask');

/** 提问框。thread 为空时开始新的提问；s 是这本书（课）能提问的内容；picker 是首页选书的部分。 */
function askForm(id, thread, s, picker) {
  if (!state.models.length) return h('p', { class: 'note' }, L('还没有设置 AI 模型，请先'), h('a', { href: '#/models' }, L('添加一个模型')), L('。'));
  const key = thread ?? id ?? 'desk', last = localStorage.getItem('askModel');
  const text = h('textarea', { name: 'question', rows: thread ? 3 : 4, required: true, maxlength: 2000, value: drafts.get(key), 'aria-label': L('问题'), oninput: () => drafts.set(key, text.value),
    placeholder: thread ? L('接着问，可以用“它”“这个”指前面说过的内容') : s.topic || picker ? L('例如：这几本书对同一个概念的讲法有什么不同？') : L('例如：这本书的主要观点是什么？某个概念该怎么理解？'),
    onkeydown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); text.form.requestSubmit(); } } });
  const model = h('select', { name: 'model' }, state.models.map((m) => h('option', { value: m.id, selected: m.id === last }, m.name)));
  const mode = (v, label, hint) => h('label', {}, h('input', { type: 'radio', name: 'mode', value: v, checked: v === 'quick' }), h('span', {}, label, hint));
  const deep = h('span', { class: 'small muted block' }), size = (n) => { deep.textContent = n ? L`读完全部约 ${words(n)}，可能要几十分钟，适合总结、对比和分析` : L('读完选中的书再回答，适合总结、对比和分析'); };
  size(s.tokens);
  if (picker) picker.changed = size;
  return h('form', { class: 'panel stack', onsubmit: act(async (f) => {
    localStorage.setItem('askModel', model.value);
    const r = await api('POST', askApi(id), { question: text.value, thread, ...(picker && { books: picker.value() }), mode: f.elements.mode.value, modelId: model.value });
    drafts.set(key, '');
    if (thread) await refresh(); else go(`${askHash(id)}/${r.thread}`);
  }) }, picker?.node, text,
    h('div', { class: 'choices ask-mode', role: 'group', 'aria-label': L('回答方式') },
      mode('quick', L('查找相关内容'), h('span', { class: 'small muted block' }, L('一两分钟，适合问具体的问题'))),
      mode('deep', L('通读全部内容'), deep)),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('提问')), state.models.length > 1 ? h('label', { class: 'sort' }, h('span', {}, L('模型')), model) : h('span', { hidden: true }, model)));
}
const askWaiting = (s) => s.waiting.length > 0 && h('p', { class: 'small muted' }, L`还有 ${s.waiting.length} 本书没有读完，回答时不会用到：${s.waiting.slice(0, 5).map(named).join(COMMA)}${s.waiting.length > 5 ? L(' 等') : ''}`);
const askAbout = (s) => (s.topic ? L('AI 会在课里的所有书中查找，根据原文分析和回答，并标出出处。') : L('AI 会在这本书里查找，根据原文分析和回答，并标出出处。'));

const askThreads = (id, threads) => threads.length > 0 && h('section', { class: 'stack' }, h('h2', {}, L('以前的提问')), h('p', { class: 'small muted' }, L('只有你自己能看到。')),
  h('ul', { class: 'threads' }, threads.map((t) => h('li', {}, h('a', { href: `${askHash(id)}/${t.id}` }, h('span', {}, t.question, t.titles?.length > 0 && h('span', { class: 'small muted block' }, booksText(t.titles))),
    h('span', { class: `small ${t.status === 'failed' ? 'danger' : 'muted'}` }, t.status === 'running' ? L('正在回答') : t.status === 'failed' ? L('没有回答成功') : t.count > 1 ? L`${t.count} 个问题` : new Date(t.updated).toLocaleDateString(LOCALE)))))));
const booksText = (titles) => `${titles.slice(0, 3).map(named).join(COMMA)}${titles.length > 3 ? L` 等 ${titles.length} 本` : ''}`;

/** 首页提问时选书。选过的书记在这台设备上，下次还是这些。 */
function bookPicker({ shelf, max }) {
  const list = [...shelf].sort((x, y) => y.ready - x.ready || byName((b) => b.title)(x, y)), ready = list.filter((b) => b.ready);
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem('askBooks')) ?? []; } catch { /* 没有存过 */ }
  const on = new Set(saved.filter((id) => ready.some((b) => b.id === id)).slice(0, max));
  if (ready.length === 1) on.add(ready[0].id);
  const count = h('p', { class: 'small muted num', role: 'status' });
  const boxes = new Map(ready.map((b) => [b.id, h('input', { type: 'checkbox', checked: on.has(b.id), onchange: (e) => { if (e.target.checked) on.add(b.id); else on.delete(b.id); update(); } })]));
  const rows = list.map((b) => h('label', {}, boxes.get(b.id) ?? h('input', { type: 'checkbox', disabled: true }), h('span', { class: b.ready ? '' : 'muted' }, b.title, ' ', h('span', { class: 'small muted num' }, b.ready ? L`约 ${words(b.tokens)}` : L('还没有读完')))));
  const clear = h('button', { type: 'button', class: 'link small', onclick: () => { on.clear(); update(); } }, L('全部不选'));
  const find = list.length > 8 && h('input', { type: 'search', placeholder: L('按书名查找'), 'aria-label': L('按书名查找'), oninput: () => { const q = find.value.trim().toLowerCase(); rows.forEach((r, i) => { r.hidden = !list[i].title.toLowerCase().includes(q); }); },
    onkeydown: (e) => { if (e.key === 'Enter') e.preventDefault(); } });
  const self = { value: () => [...on], tokens: () => ready.reduce((n, b) => n + (on.has(b.id) ? b.tokens : 0), 0), changed: () => {},
    node: h('fieldset', { class: 'stack' }, h('legend', {}, L('根据哪些书回答')), find, h('div', { class: 'toc' }, rows), h('div', { class: 'row between' }, count, clear)) };
  function update() {
    localStorage.setItem('askBooks', JSON.stringify([...on]));
    for (const [id, box] of boxes) { box.checked = on.has(id); box.disabled = !on.has(id) && on.size >= max; }
    count.textContent = !on.size ? L('还没有选书') : L`选了 ${on.size} 本，约 ${words(self.tokens())}` + (on.size >= max ? L`。一次最多选 ${max} 本` : '');
    clear.hidden = !on.size;
    self.changed(self.tokens());
  }
  update();
  return self;
}

const showDesk = () => page(async () => { const [s] = await Promise.all([api('GET', '/asks'), loadState()]); return s; }, (s) => {
  document.title = `${L('提问')} · ${BRAND}`;
  const any = s.shelf.some((b) => b.ready), picker = any && bookPicker(s);
  return [
    h('div', { class: 'head stack' }, h('h1', {}, L('向书提问')), h('p', { class: 'small muted' }, L('选一本或几本书，AI 会在里面查找，根据原文分析和回答，并标出出处。'))),
    h('div', { class: 'stack' },
      any ? askForm(null, null, { tokens: picker.tokens() }, picker) : h('p', { class: 'note' }, L('还没有读完的书。先添加一本书，读完后就可以提问。'), ' ', h('a', { href: '#/books' }, L('去书架'))),
      askThreads(null, s.threads)),
  ];
}, { reading: true, busy: (s) => s.threads.some((t) => t.status === 'running') });

const showAsk = (id) => page(async () => { const [s] = await Promise.all([api('GET', `/books/${id}/asks`), loadState()]); return s; }, (s) => {
  document.title = L`提问 · ${s.title}`;
  return [
    h('p', { class: 'small crumb' }, h('a', { href: `#/book/${id}` }, `← ${s.title}`)),
    h('div', { class: 'head stack' }, h('h1', {}, s.topic ? L('向这门课提问') : L('向这本书提问')), h('p', { class: 'small muted' }, askAbout(s))),
    h('div', { class: 'stack' },
      s.books ? askForm(id, null, s) : h('p', { class: 'note' }, s.topic ? L('课里还没有读完的书，读完一本后就可以提问。') : L('这本书还没有读取完成，读完后就可以提问。')),
      s.books > 0 && askWaiting(s),
      askThreads(id, s.threads)),
  ];
}, { reading: true, busy: (s) => s.threads.some((t) => t.status === 'running') });

function askCard(id, a, s, last) {
  const call = (path, body) => act(async () => { await api('POST', `${askApi(id)}/${a.id}/${path}`, body); await refresh(); });
  const btn = (label, fn) => h('button', { class: 'link small', onclick: fn }, label);
  const showSource = async (c) => {
    try {
      const x = await api('GET', `${askApi(id)}/${a.id}/sources/${c}`);
      dialog(x.paged ? L`原文：第 ${x.n} 页` : L`原文：${x.chapter}`, s.topic && h('p', { class: 'small muted' }, named(x.bookTitle)), sourceText(x.book, x.text), h('div', { class: 'row' }, h('button', { onclick: () => go(`#/book/${x.book}/read/${x.n}`) }, L('在原书中打开')), h('button', { onclick: (e) => e.currentTarget.closest('dialog').close() }, L('关闭'))));
    } catch (e) { if (!e.auth) toast(e.message); }
  };
  const p = a.progress, step = !p ? L('准备中') : p.step === 'read' ? L`正在通读，${p.done} / ${p.total}` + (p.eta ? L`，大约还要 ${duration(p.eta)}` : '') : p.step === 'write' ? L('正在写回答') : L('正在书里查找');
  return h('section', { class: 'stack qa' },
    h('h2', { class: 'question' }, a.question),
    a.status === 'running' && h('div', { class: 'stack' }, h('div', { class: 'row between' }, h('p', { class: 'small muted num' }, `${step}…`), h('button', { onclick: call('stop') }, L('停止'))), p?.step === 'read' && bar({ progress: p })),
    a.status === 'failed' && h('div', { class: 'note bad stack' }, h('p', {}, tr(a.error)), h('div', {}, h('button', { onclick: call('retry', {}) }, L('重新回答')))),
    a.answer && h('article', { class: 'prose' }, parseMd(a.answer).map((x) => build(x, showSource))),
    a.status === 'done' && [
      a.sources.length ? h('details', { class: 'panel' }, h('summary', {}, L`依据的原文（${a.sources.length} 段）`),
        h('ul', { class: 'cites' }, a.sources.map((x) => h('li', {}, h('button', { class: 'link', onclick: () => showSource(x.id) }, `${Number(x.id.slice(1))}. ${s.topic ? named(x.bookTitle) : ''}${x.paged ? L`第 ${x.n} 页：${x.head}…` : x.chapter}`)))))
        : h('p', { class: 'note' }, L('这个回答没有标出原文依据，请谨慎参考。')),
      h('div', { class: 'row' }, h('span', { class: 'small muted' }, a.mode === 'deep' ? L('已通读全部内容') : L('根据查找到的部分内容回答，书里其他地方可能还有相关的内容。')), a.mode !== 'deep' && last && btn(L('通读全部内容再回答'), call('retry', { mode: 'deep' })), last && btn(L('重新回答'), call('retry', {})))]);
}

const showThread = (id, thread) => page(async () => { const [s] = await Promise.all([api('GET', `${askApi(id)}/${thread}`), state.models.length || loadState()]); return s; }, (s) => {
  document.title = id ? L`提问 · ${s.title}` : `${L('提问')} · ${BRAND}`;
  const end = s.list.at(-1);
  return [
    h('div', { class: 'row between crumb' }, h('a', { class: 'small', href: askHash(id) }, id ? L`← ${s.title} 的提问` : L('← 提问')),
      h('span', { class: 'row' }, s.list.some((a) => a.status === 'done') && h('button', { class: 'link small', onclick: () => askExportDialog(id, thread) }, L('导出')),
      h('button', { class: 'link small', onclick: () => confirmBox(L('删除这次提问？'), L('其中的问题和回答都会删除，无法恢复。'), L('删除'), async () => { await api('DELETE', `${askApi(id)}/${thread}`); go(askHash(id)); }) }, L('删除')))),
    !id && h('p', { class: 'small muted ask-books' }, L('根据这些书回答：'), s.picked.map((b, i) => [i > 0 && COMMA, h('a', { href: `#/book/${b.id}` }, named(b.title))]), s.gone > 0 && L`（另有 ${s.gone} 本已经删除）`),
    s.list.map((a) => askCard(id, a, s, a === end)),
    h('div', { class: 'stack' }, end.status === 'running' ? h('p', { class: 'small muted' }, L('可以离开这个页面，回答写好后会保存在这里。')) : s.books ? [askForm(id, thread, s), askWaiting(s)] : h('p', { class: 'note' }, L('选的书已经删除或没有读完，不能接着问。'))),
  ];
}, { reading: true, busy: (s) => s.list.some((a) => a.status === 'running') });

// ---------- 朗读 ----------

const RATES = [1, 1.5, 2, 2.5, 3];
const VOICES = { f1: L('女声 1（低沉）'), f2: L('女声 2（适中）'), f3: L('女声 3（较高）'), f4: L('女声 4（高）'), m1: L('男声 1（低沉）'), m2: L('男声 2（较低）'), m3: L('男声 3（适中）'), m4: L('男声 4（较高）'), e1: L('英文女声 1（美）'), e2: L('英文女声 2（美）'), e3: L('英文女声 3（英）') };
let here = null; // 正在看的讲义或原文
let listening = null; // 正在读的：{ hash, place, voiceKey }
let resume = null; // 打开页面后自动开始读：{ hash, i }
let follow = 0; // 自动翻过的空白页数
const heard = (book) => { try { return JSON.parse(localStorage.getItem(`listen:${book}`)); } catch { return null; } };

const player = new Player({
  load: async (text, voice, speed, signal) => {
    const r = await fetch('/api/speech', { method: 'POST', headers: { 'x-btk': '1', 'content-type': 'application/json' }, body: JSON.stringify({ text, voice, speed }), signal });
    if (r.ok) return r.blob();
    if (r.status === 401) showLogin();
    const { error } = await r.json().catch(() => ({}));
    throw Object.assign(new Error(tr(error) ?? L`请求失败（${r.status}）`), { skip: error === SILENT });
  },
  change: () => drawPlayer(),
  fail: (e) => toast(e.message),
  end: () => {
    const { place } = listening;
    if (!place.next) { localStorage.removeItem(`listen:${place.book}`); stopListening(); toast(L('已经读完了')); return; }
    resume = { hash: place.next, i: 0 };
    go(place.next);
  },
});
const SILENT = /^这句没有可以朗读的文字$/.source.slice(1, -1); // 服务器的提示，用来判断，不翻译
const mark = globalThis.Highlight && CSS.highlights ? (range) => (range ? CSS.highlights.set('speaking', new Highlight(range)) : CSS.highlights.delete('speaking')) : () => {};

/** 从头、从上次停下的地方，或从选中的地方（range）开始读。 */
function listen(range, i) {
  if (!tools?.root.isConnected) return;
  const list = collect(tools.root, here.place === 'source');
  if (!list.length) { toast(L('这里没有可以朗读的文字')); return; }
  if (range) i = Math.max(0, list.findIndex((x) => x.range.compareBoundaryPoints(Range.START_TO_END, range) > 0));
  else if (i === undefined) { const last = heard(here.book); i = last?.hash === pageHash() && last.i < list.length ? last.i : 0; }
  const chinese = isChinese(list.map((x) => x.text).join('')), voiceKey = chinese ? 'voice:zh' : 'voice:en';
  const saved = localStorage.getItem(voiceKey);
  listening = { hash: pageHash(), place: here, voiceKey };
  player.rate = RATES.find((x) => x === Number(localStorage.getItem('voice:rate'))) ?? 1;
  player.voice = state.speech.voices.includes(saved) ? saved : chinese ? 'f2' : 'e1';
  player.start(list, i);
}
/** 这一页的地址，不含书签编号。 */
const pageHash = () => `#/book/${here.book}/${here.place === 'source' ? 'read' : 'lesson'}/${here.n}`;
function stopListening() { listening = null; resume = null; follow = 0; player.stop(); mark(null); }
/** 离开正在读的页面就停下；自动翻到下一页时不停。 */
function leaveListening() {
  here = null;
  if (resume && resume.hash !== location.hash) resume = null;
  if (listening && !resume) stopListening();
}
/** 页面画好以后：自动接着读，或者在内容刷新后重新标出正在读的句子。 */
function syncListening(first) {
  if (first && resume) {
    const { i } = resume;
    if (here?.blank && here.next && follow++ < 20) { resume = { hash: here.next, i: 0 }; go(here.next); return; }
    resume = null;
    follow = 0;
    if (tools?.root.isConnected && here.next !== undefined) {
      if (collect(tools.root, here.place === 'source').length || !here.next) listen(null, i); else { resume = { hash: here.next, i: 0 }; go(here.next); }
      return;
    }
    if (listening) stopListening();
    toast(L('这里没有可以朗读的文字'));
    return;
  }
  if (!listening || first || !tools?.root.isConnected) return;
  const list = collect(tools.root, here.place === 'source');
  if (list.length === player.list.length && list.every((x, k) => x.text === player.list[k].text)) { player.list = list; drawPlayer(); } else stopListening(); // 换了语言等，内容不同了
}

const $player = h('section', { id: 'player', 'aria-label': L('朗读'), hidden: true });
document.body.append($player);
const $play = h('button', { class: 'primary', onclick: () => player.toggle() });
const $at = h('span', { class: 'small num' });
const $rate = h('select', { 'aria-label': L('速度'), onchange: () => { localStorage.setItem('voice:rate', $rate.value); player.set({ rate: Number($rate.value) }); } }, RATES.map((x) => h('option', { value: x }, L`${x} 倍`)));
const $voice = h('select', { 'aria-label': L('声音'), onchange: () => { localStorage.setItem(listening.voiceKey, $voice.value); player.set({ voice: $voice.value }); } });
$player.append(h('div', { class: 'row' }, h('button', { class: 'icon', 'aria-label': L('上一句'), title: L('上一句'), onclick: () => player.go(player.i - 1) }, '⏮'), $play, h('button', { class: 'icon', 'aria-label': L('下一句'), title: L('下一句'), onclick: () => player.go(player.i + 1) }, '⏭'), $at),
  h('div', { class: 'row' }, $rate, $voice, h('button', { class: 'icon', 'aria-label': L('停止朗读'), title: L('停止朗读'), onclick: stopListening }, '✕')));

let spoken = null; // 上次标出的句子
function drawPlayer() {
  $player.hidden = !player.on;
  document.body.classList.toggle('listening', player.on);
  if (!player.on || !listening) { spoken = null; if (navigator.mediaSession) navigator.mediaSession.playbackState = 'none'; return; }
  const { i, list, playing, waiting } = player, now = list[i];
  $play.textContent = playing ? L('暂停') : L('播放');
  $at.textContent = playing && waiting ? L('正在准备…') : L`第 ${i + 1} / ${list.length} 句`;
  if (!$voice.options.length) $voice.append(...state.speech.voices.map((v) => h('option', { value: v }, VOICES[v])));
  $voice.value = player.voice;
  $rate.value = player.rate;
  if (now.range !== spoken) {
    const seen = !spoken || visible(spoken) || !spoken.startContainer.isConnected;
    mark(spoken = now.range);
    if (seen && !visible(now.range)) scrollBy({ top: now.range.getBoundingClientRect().top - innerHeight * 0.3, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); // 用户自己翻到别处时不拉回来
    localStorage.setItem(`listen:${listening.place.book}`, JSON.stringify({ hash: listening.hash, i }));
    if (navigator.mediaSession) navigator.mediaSession.metadata = new MediaMetadata({ title: listening.place.title, album: listening.place.bookTitle });
  }
  if (navigator.mediaSession) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
}
const visible = (r) => { const b = r.getBoundingClientRect(); return b.bottom > 0 && b.bottom < innerHeight - $player.offsetHeight; };
for (const [k, fn] of [['play', () => { if (!player.playing) player.toggle(); }], ['pause', () => { if (player.playing) player.toggle(); }], ['previoustrack', () => player.go(player.i - 1)], ['nexttrack', () => player.go(player.i + 1)]]) try { navigator.mediaSession?.setActionHandler(k, fn); } catch { /* 有的浏览器不支持 */ }

let marksBy = 'all';
const showMarks = (id) => page(() => api('GET', `/books/${id}/marks`), ({ title, marks }) => {
  document.title = L`书签和笔记 · ${title}`;
  const box = h('div', { class: 'stack' });
  const draw = (by) => {
    marksBy = by;
    const list = marks.filter((m) => by === 'all' || m.kind === by);
    box.replaceChildren(...(list.length ? list.map((m) => h('div', { class: 'panel stack' },
      h('p', { class: 'small' }, m.n ? h('a', { href: `#/book/${m.book}/${m.place === 'lesson' ? 'lesson' : 'read'}/${m.n}/${m.id}` }, `${m.book === id ? '' : named(m.bookTitle)}${m.place === 'source' ? L('原文 ') : ''}${tr(m.where)}`) : tr(m.where), h('span', { class: 'muted' }, `　${new Date(m.created).toLocaleDateString(LOCALE)}`)),
      quoteBox(m.quote), markCard({ book: m.book }, m))) : [h('p', { class: 'muted' }, marks.length ? L('没有这一类记录。') : L('还没有记录。阅读原文或课程时，选中文字就可以加书签、写笔记或精讲。'))]));
  };
  draw(marksBy);
  return [
    h('p', { class: 'small crumb' }, h('a', { href: `#/book/${id}` }, `← ${title}`)),
    h('div', { class: 'head stack' }, h('h1', {}, L('书签和笔记')), h('p', { class: 'small muted' }, L('只有你自己能看到。')),
      h('div', { class: 'choices', role: 'group', 'aria-label': L('类别') }, [['all', L('全部')], ...Object.entries(KIND)].map(([k, x]) => h('label', {}, h('input', { type: 'radio', name: 'marks-by', checked: k === marksBy, onchange: () => draw(k) }), h('span', {}, `${x} ${k === 'all' ? marks.length : marks.filter((m) => m.kind === k).length}`))))),
    box,
  ];
}, { reading: true, busy: explaining });

// ---------- 校对扫描页 ----------

const showPage = (id, n) => page(async () => ({ book: await api('GET', `/books/${id}/pages`), p: await api('GET', `/books/${id}/pages/${n}`) }), ({ book, p }) => {
  document.title = L`第 ${p.n} 页 · ${book.title}`;
  $main.className = 'proof';
  const doubtful = (x) => !x.edited && (x.kind === 'error' || x.score < 0.9);
  const nextLow = book.list.find((x) => x.n > p.n && doubtful(x)) ?? book.list.find((x) => x.n !== p.n && doubtful(x));
  const text = h('textarea', { value: p.text ?? '', 'aria-label': L`第 ${p.n} 页的文字`, spellcheck: 'false' });
  const tables = h('div', { class: 'stack' });
  const save = async () => { if (text.value !== (p.text ?? '')) { await api('PUT', `/books/${id}/pages/${p.n}`, { text: text.value }); p.text = text.value; toast(L('已保存')); } };
  const figures = h('div', { class: 'stack' });
  let undo = null; // 换成图片之前的文字
  const change = async (value) => { const old = text.value; text.value = value; drawFigures(); try { await save(); undo = old; } catch (e) { text.value = old; throw e; } finally { drawFigures(); } };
  const pick = (f, line) => figureDialog(id, p, text, f, (make) => change(line === undefined ? make : text.value.split('\n').map((l, i) => (i === line ? make : l)).join('\n')));
  function drawFigures() {
    const list = text.value.split('\n').map((l, i) => [parseFigure(l), i]).filter(([f]) => f);
    figures.replaceChildren(...[
      h('div', { class: 'row' }, h('button', { onclick: () => pick() }, L('用图片代替文字')), undo !== null && h('button', { class: 'link', onclick: act(async () => { await change(undo); undo = null; drawFigures(); }) }, L('撤销上一次'))),
      ...list.map(([f, i]) => h('div', { class: 'panel' }, figure(id, f), h('div', { class: 'row' }, h('button', { onclick: () => pick(f, i) }, L('调整')), h('button', { onclick: act(() => change(text.value.split('\n').filter((_, j) => j !== i).join('\n'))) }, L('去掉图片'))))),
    ].filter(Boolean));
    const found = withTables(text.value.split('\n')).filter((x) => x.rows);
    tables.replaceChildren(...(found.length ? [h('details', { class: 'panel', open: true }, h('summary', {}, L`表格预览（${found.length}）`), h('div', { class: 'prose stack' }, found.map((x) => tableBox(x.rows))))] : []));
  }
  beforeLeave = save;
  text.addEventListener('change', drawFigures);
  drawFigures();
  const to = (k, label, cls) => h('button', { class: cls, disabled: k < 1 || k > book.total, onclick: act(async () => { await save(); go(`#/book/${id}/page/${k}`); }) }, label);
  const jump = h('input', { type: 'number', min: 1, max: book.total, value: p.n, 'aria-label': L('跳到第几页'), onchange: act(async () => { const k = Number(jump.value); if (k >= 1 && k <= book.total) { await save(); go(`#/book/${id}/page/${k}`); } }) });
  const how = p.edited ? L('已校对') : { ai: L('AI 看原页识别的文字'), text: L('文件自带的文字'), ocr: L`OCR 识别，把握 ${Math.round(p.score * 100)}%`, error: L('这一页读取失败，可以试试重新识别，或对照原页手动输入') }[p.kind];
  return [
    h('p', { class: 'small crumb' }, h('button', { class: 'link', onclick: act(async () => { await save(); go(`#/book/${id}`); }) }, `← ${book.title}`)),
    h('div', { class: 'row between head' },
      h('div', {}, h('h1', {}, L('校对文字')), h('p', { class: 'small muted num' }, how)),
      h('div', { class: 'row' }, to(p.n - 1, L('上一页')), jump, h('span', { class: 'muted num' }, `/ ${book.total}`), to(p.n + 1, L('下一页'), 'primary'))),
    h('div', { class: 'sheet' },
      h('a', { href: `/api/books/${id}/pages/${p.n}/image`, target: '_blank', title: L('打开大图') }, h('img', { src: `/api/books/${id}/pages/${p.n}/image`, alt: L`第 ${p.n} 页原图` })),
      h('div', { class: 'stack' }, figures, text, tables,
        p.diff && (p.diff.short || p.diff.missing.length + p.diff.extra.length > 0) && h('div', { class: 'note small' }, L('AI 识别的和原来读到的文字有出入，请对照原图：'), h('ul', {},
          p.diff.short && h('li', {}, L('文字少了一些，可能有漏掉的段落')),
          p.diff.missing.length > 0 && h('li', {}, L`AI 没有写出的数字：${p.diff.missing.join(COMMA)}`),
          p.diff.extra.length > 0 && h('li', {}, L`原来没有、AI 多出来的数字：${p.diff.extra.join(COMMA)}`))),
        p.doubt.length > 0 && h('div', { class: 'note small' }, L('这些地方把握较低，请对照原图：'), h('ul', {}, p.doubt.slice(0, 12).map((x) => h('li', {}, x)))),
        h('p', { class: 'small muted' }, L('一行是一段。标题行前面加 # 和一个空格，会用来分章。以 ![ 开头的一行是图片，可以上下移动位置。翻页时自动保存。'), book.hasCourse && L('这本书已经有课程，改动要重新安排课程后才生效。')),
        h('div', { class: 'row' }, h('button', { onclick: act(async () => { await save(); route(); }) }, L('保存')),
          h('button', { onclick: act(async (b) => { b.textContent = L('正在识别…'); try { await api('POST', `/books/${id}/pages/${p.n}/ocr`); } finally { b.textContent = L('重新识别这一页'); } if (location.hash === `#/book/${id}/page/${p.n}`) route(); }) }, L('重新识别这一页')),
          h('button', { onclick: act(async () => { await save(); await visionDialog({ id, title: book.title }, p); }) }, L('用 AI 识别这一页')),
          p.kind === 'ai' && h('button', { class: 'link', onclick: () => confirmBox(L('恢复原来的文字？'), L('这一页会变回原来读到的文字，AI 识别的和校对过的内容会去掉。'), L('恢复'), async () => { beforeLeave = null; text.value = p.text ?? ''; await api('POST', `/books/${id}/pages/${p.n}/restore`); route(); }) }, L('恢复原来的文字')),
          nextLow && h('button', { onclick: act(async () => { await save(); go(`#/book/${id}/page/${nextLow.n}`); }) }, L('下一个要检查的页')),
          h('button', { class: 'link', onclick: () => confirmBox(L('全部重新识别？'), L`会忽略文件自带的文字，对全部 ${book.total} 页重新做 OCR，大约需要 ${duration(book.total * 6)}。已经校对过的内容会丢失。`, L('重新识别'), async () => { await api('POST', `/books/${id}/rescan`); go(`#/book/${id}`); }) }, L('整本重新识别'))))),
  ];
});

/** 用能看图的模型重新识别：给出 p 时只做这一页，否则选一批页。选好模型就先检查它能不能看图。 */
async function visionDialog(b, p) {
  if (!state.models.length) await loadState();
  const { models, speed } = state;
  if (!models.length) { dialog(L('先添加一个模型'), h('p', {}, L('需要一个能看图的 AI 模型。')), h('div', { class: 'row' }, h('a', { class: 'btn primary', href: '#/models' }, L('去添加')), cancel())); return; }
  const w = p ? null : await api('GET', `/books/${b.id}/vision`);
  const last = localStorage.getItem('visionModel');
  const model = h('select', { name: 'modelId', onchange: () => check() }, models.map((m) => h('option', { value: m.id, selected: last ? m.id === last : m.vision }, m.name)));
  const status = h('div', { role: 'status' }), info = h('p', { class: 'num' });
  const submit = h('button', { class: 'primary', type: 'submit', disabled: true }, L('开始识别'));
  const pages = h('input', { name: 'pages', placeholder: '36-41, 49', autocomplete: 'off', 'aria-label': L('页码') });
  const options = w && [['table', L`有表格的页（${w.table}）`, w.table], ['low', L`把握较低的页（${w.low}）`, w.low], ['all', L`全部没校对过的页（${w.all}）`, w.all], ['pick', L('指定页码'), 1]];
  const first = options?.find(([, , n]) => n)[0];
  const which = () => (w ? new FormData(form).get('which') : 'one');
  let ready = null; // 正在检查的模型
  async function check() {
    const id = model.value;
    ready = id;
    submit.disabled = true;
    status.replaceChildren(h('p', { class: 'small muted' }, L('正在检查这个模型能不能看图…')));
    let ok, error;
    try { ok = (await api('POST', `/models/${id}/vision`)).vision; } catch (e) { if (e.auth) return; error = e.message; }
    if (ready !== id) return; // 又换了别的模型
    submit.disabled = !ok;
    status.replaceChildren(ok ? h('p', { class: 'note ok' }, L('这个模型能看图，可以使用。')) : error ? h('p', { class: 'note bad' }, L`检查没有完成：${error}`)
      : h('div', { class: 'note bad' }, h('p', {}, h('strong', {}, L('这个模型没有 OCR（看图）功能，不能识别原页。'))), h('p', {}, L('请换一个能看图的模型。自己的服务器用 llama.cpp 时，要同时加载配套的 mmproj 文件。'))));
    draw();
  }
  function draw() {
    const k = which(), n = { one: 1, pick: 0 }[k] ?? w[k], x = speed[`vision:${model.value}`];
    if (w) pages.parentElement.hidden = k !== 'pick';
    info.textContent = k === 'pick' ? '' : x ? L`${n} 页，大约需要 ${duration(n * x)}。` : L('每页大约需要半分钟到一分钟，看模型快慢。');
  }
  const form = h('form', { onchange: () => draw(), onsubmit: act(async () => {
    localStorage.setItem('visionModel', model.value);
    if (!p) { const r = await api('POST', `/books/${b.id}/vision`, { modelId: model.value, which: which(), pages: pages.value }); d.close(); toast(L`${r.count} 页开始识别`); go(`#/book/${b.id}`); return; }
    const here = location.hash;
    submit.textContent = L('正在识别，可能要一分钟…');
    try { await api('POST', `/books/${b.id}/pages/${p.n}/vision`, { modelId: model.value }); } finally { submit.textContent = L('开始识别'); }
    d.close();
    if (location.hash === here) route();
  }) },
    h('p', { class: 'muted' }, L('让 AI 直接看原页的图，重新写出文字和表格。适合有表格、公式，或者原来识别得不好的页。')),
    h('label', {}, h('span', {}, L('用哪个模型')), model), status,
    w && h('fieldset', {}, h('legend', {}, L('识别哪些页')), h('div', { class: 'choices' }, options.map(([k, label, n]) => h('label', {}, h('input', { type: 'radio', name: 'which', value: k, checked: k === first, disabled: !n }), h('span', {}, label))))),
    w && h('label', { hidden: true }, h('span', {}, L('页码')), pages),
    info,
    w && (w.edited > 0 || w.ai > 0) && h('p', { class: 'small muted' }, L`校对过的 ${w.edited} 页不会改动；已经用 AI 识别过的 ${w.ai} 页，只有指定页码时才会重做。`),
    !!p?.edited && h('p', { class: 'note' }, L('这一页校对过，重新识别会替换校对过的文字。')),
    h('p', { class: 'small muted' }, L('使用在线模型时，页面图片会发送给该服务商，并按用量收费。AI 也可能看错，重要的数字请对照原页。')),
    h('div', { class: 'row' }, submit, cancel()));
  const d = dialog(p ? L`用 AI 识别第 ${p.n} 页` : L('用 AI 识别原页'), form);
  draw();
  check();
}

/** 在原页上框选一块，用图片代替识别出的文字。f：正在调整的图；done(新文字，调整时是新的一行)。 */
function figureDialog(id, p, text, f, done) {
  const sel = [text.selectionStart, text.selectionEnd], chosen = !f && text.value.slice(...sel).trim();
  let [l, t, r, b, rotate] = f ? f.spec.split('-').map(Number) : [0, 0, 1000, 1000, 0];
  let whole = !f, turned = !!f;
  const img = h('img', { src: `/api/books/${id}/pages/${p.n}/image`, alt: L`第 ${p.n} 页原图`, draggable: 'false' });
  const box = h('i'), area = h('div', { class: 'crop' }, img, box);
  const preview = h('img', { alt: L('截取结果') });
  const caption = h('input', { maxlength: 100, value: f?.caption ?? '', placeholder: L('例如：图 3-35 单片机实验板原理图') });
  const how = h('select', {}, [...(chosen ? [['selected', L`替换刚才选中的文字（${chosen.length} 字）`]] : []), ['inside', L('去掉框内识别出的文字')], ['all', L('替换这一页的全部文字')], ['none', L('保留所有文字，只加图片')]].map(([v, x]) => h('option', { value: v }, x)));
  const size = h('p', { class: 'small muted', role: 'status' });
  let touched = false;
  how.addEventListener('change', () => { touched = true; });

  const lines = () => { const w = p.h * (img.naturalWidth / img.naturalHeight || 0.7); return p.lines.map((x) => { const cx = (x.x0 + x.x1) / 2 / w * 1000, cy = (x.y0 + x.y1) / 2 / p.h * 1000; return { ...x, inside: cx >= l && cx <= r && cy >= t && cy <= b, above: cy < t }; }); };
  const spec = () => [l, t, r, b, rotate].join('-');
  const frame = () => Object.assign(box.style, { left: `${l / 10}%`, top: `${t / 10}%`, width: `${(r - l) / 10}%`, height: `${(b - t) / 10}%` });
  function update() {
    frame();
    if (!turned) { const inside = lines().filter((x) => x.inside); rotate = inside.length > 3 && inside.filter((x) => x.vertical).length > inside.length * 0.6 ? 90 : 0; } // 字大多是竖的，图多半是横放的
    if (!touched && !f) how.value = chosen ? 'selected' : whole ? 'all' : 'inside';
    size.textContent = whole ? L('现在是整页。在原页上拖动，可以只框出需要的部分。') : L('重新拖动可以换一块。');
    preview.src = figureUrl(id, { page: p.n, spec: spec() });
  }
  area.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    e.preventDefault();
    area.setPointerCapture(e.pointerId);
    const rect = area.getBoundingClientRect(), before = [l, t, r, b];
    const at = (ev) => [(ev.clientX - rect.left) / rect.width, (ev.clientY - rect.top) / rect.height].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 1000));
    const [x, y] = at(e);
    const move = (ev) => { const [u, v] = at(ev); [l, r] = [Math.min(x, u), Math.max(x, u)]; [t, b] = [Math.min(y, v), Math.max(y, v)]; frame(); };
    const end = () => {
      area.removeEventListener('pointermove', move);
      for (const k of ['pointerup', 'pointercancel']) area.removeEventListener(k, end);
      if (r - l < 20 || b - t < 20) { [l, t, r, b] = before; frame(); return; } // 只是点了一下
      whole = r - l > 950 && b - t > 950;
      update();
    };
    area.addEventListener('pointermove', move);
    for (const k of ['pointerup', 'pointercancel']) area.addEventListener(k, end);
  });

  const d = dialog(f ? L('调整图片') : L('用图片代替文字'), h('div', { class: 'cropper' }, area, h('form', { onsubmit: act(async () => {
    const line = figureLine({ caption: caption.value, page: p.n, spec: spec() }), v = text.value;
    await done(f ? line : how.value === 'all' ? line : how.value === 'inside' ? replaceInside(v, lines(), line)
      : how.value === 'selected' ? [v.slice(0, sel[0]).trimEnd(), line, v.slice(sel[1]).trimStart()].filter(Boolean).join('\n') : replaceInside(v, lines().map((x) => ({ ...x, inside: false })), line));
    d.close();
  }) }, size, h('div', { class: 'stack' }, preview, h('div', {}, h('button', { type: 'button', onclick: () => { turned = true; rotate = (rotate + 90) % 360; update(); } }, L('旋转 90°')))),
    h('label', {}, h('span', {}, L('图的说明（可不填）')), caption, h('span', { class: 'small muted' }, L('AI 看不到图片，只能看到说明。写清楚图号和内容，讲课时才会提到它。'))),
    !f && h('label', {}, h('span', {}, L('原来的文字')), how),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, f ? L('保存') : L('换成图片')), cancel()))));
  d.classList.add('wide');
  if (img.complete) update(); else { frame(); img.addEventListener('load', update, { once: true }); }
}

// ---------- 账号 ----------

const newPassword = (label) => h('label', {}, h('span', {}, label), h('input', { type: 'password', name: 'password', required: true, minlength: 8, maxlength: 200, autocomplete: 'new-password' }), h('span', { class: 'small muted' }, L('至少 8 位')));
const nameInput = (value) => h('label', {}, h('span', {}, L('用户名')), h('input', { name: 'name', required: true, maxlength: 30, autocomplete: 'off', autocapitalize: 'none', value }));

const showAccount = () => page(async () => { const { user } = await loadState(); return { user, list: user?.admin ? await api('GET', '/users') : [] }; }, ({ user, list }) => {
  document.title = `${L('账号')} · ${BRAND}`;
  if (!user) return [
    h('div', { class: 'head stack' }, h('h1', {}, L('账号')), h('p', { class: 'muted' }, L('现在打开网页不需要登录。设置管理员之后，每个人都要用自己的账号登录，学习进度也会分开记录。'))),
    h('form', { class: 'panel', onsubmit: act(async (f) => { await api('POST', '/setup', { name: f.elements.name.value, password: f.password.value }); toast(L('管理员已设置，可以增加用户了')); route(); }) },
      h('h2', {}, L('设置管理员')), nameInput('admin'), newPassword(L('密码')),
      h('p', { class: 'small muted' }, L('目前的学习记录会归到这个账号下。')),
      h('div', {}, h('button', { class: 'primary', type: 'submit' }, L('设置管理员'))))];
  return [
    h('div', { class: 'row between head' }, h('div', {}, h('h1', {}, L('账号')), h('p', { class: 'muted' }, L`${user.name}，${user.admin ? L('管理员') : L('普通用户')}`)), h('button', { onclick: passwordDialog }, L('修改我的密码'))),
    user.admin && h('div', { class: 'stack' },
      h('div', { class: 'row between' }, h('h2', {}, L`用户（${list.length}）`), h('button', { class: 'primary', onclick: addUserDialog }, L('增加用户'))),
      h('p', { class: 'small muted' }, L('所有人共用书架和模型，都可以加书、安排课程、修改和删除。学习进度各记各的。只有管理员能增加和删除用户。')),
      h('ul', { class: 'files' }, list.map((u) => h('li', {}, h('span', {}, u.name, u.admin && h('span', { class: 'tag' }, L('管理员'))),
        !u.admin && h('button', { onclick: () => resetDialog(u) }, L('重设密码')),
        !u.admin && h('button', { class: 'danger', onclick: () => confirmBox(L('删除这个用户？'), L`“${u.name}”将不能再登录，学习进度和笔记会永久删除。书和课程不受影响。`, L('永久删除'), async () => { await api('DELETE', `/users/${u.id}`); route(); }) }, L('删除')))))),
  ];
});

function addUserDialog() {
  const d = dialog(L('增加用户'), h('form', { onsubmit: act(async (f) => { const u = await api('POST', '/users', { name: f.elements.name.value, password: f.password.value }); d.close(); toast(L`已增加用户“${u.name}”`); route(); }) },
    nameInput(''), newPassword(L('初始密码')), h('p', { class: 'small muted' }, L('把用户名和初始密码告诉对方，登录后可以自己修改密码。')),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('增加用户')), cancel())));
}
function resetDialog(u) {
  const d = dialog(L`重设“${u.name}”的密码`, h('form', { onsubmit: act(async (f) => { await api('PUT', `/users/${u.id}/password`, { password: f.password.value }); d.close(); toast(L('密码已重设，对方需要重新登录')); }) },
    newPassword(L('新密码')), h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('重设密码')), cancel())));
}
function passwordDialog() {
  const d = dialog(L('修改我的密码'), h('form', { onsubmit: act(async (f) => { await api('POST', '/password', { old: f.old.value, password: f.password.value }); d.close(); toast(L('密码已修改，其他设备需要重新登录')); }) },
    h('label', {}, h('span', {}, L('原来的密码')), h('input', { type: 'password', name: 'old', required: true, autocomplete: 'current-password' })),
    newPassword(L('新密码')), h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('修改密码')), cancel())));
}

// ---------- 外观 ----------

/** 背景颜色和字体大小。选了马上生效，只影响这台设备。 */
function lookDialog() {
  const { look } = globalThis, now = look.read();
  const NAMES = { '': L('蓝紫（默认）'), white: L('白色'), paper: L('米黄'), green: L('浅绿'), gray: L('浅灰'), dark: L('夜间') };
  const DOTS = { '': 'linear-gradient(150deg, #b8d6fd, #eee6fd)', white: '#fff', paper: '#f5ead2', green: '#d3e7cf', gray: '#e6e8ec', dark: '#12151f' };
  const SIZE = [L('小'), L('标准'), L('大'), L('特大'), L('最大')];
  const radio = (name, value, on, fn, ...label) => h('label', {}, h('input', { type: 'radio', name, value, checked: on, onchange: fn }), ...label);
  const dot = (bg) => { const s = h('span', { class: 'swatch' }); s.style.background = bg; return s; };
  const color = h('input', { type: 'color', value: now.color, 'aria-label': L('自选颜色'), oninput: () => { form.querySelector('[value=custom]').checked = true; look.save({ theme: 'custom', color: color.value }); } });
  const form = h('form', { onsubmit: (e) => { e.preventDefault(); d.close(); } },
    h('fieldset', {}, h('legend', {}, L('背景颜色')), h('div', { class: 'choices' },
      look.THEMES.map((t) => radio('theme', t, now.theme === t, () => look.save({ theme: t }), dot(DOTS[t]), h('span', {}, NAMES[t]))),
      radio('theme', 'custom', now.theme === 'custom', () => look.save({ theme: 'custom', color: color.value }), h('span', {}, L('自选颜色')), color)),
      h('p', { class: 'small muted' }, L('自选的颜色让文字看不清时，会自动调浅或调深。'))),
    h('fieldset', {}, h('legend', {}, L('字体大小')), h('div', { class: 'choices' }, look.SIZES.map((n, i) => radio('size', n, now.size === n, () => look.save({ size: n }), h('span', {}, SIZE[i]))))),
    h('p', { class: 'small muted' }, L('只改变这台设备上的显示。')),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('完成')), h('button', { type: 'button', onclick: () => { look.save({ theme: '', size: 16 }); d.close(); } }, L('恢复默认'))));
  const d = dialog(L('外观'), form);
}

// ---------- 模型 ----------

// 只预填服务地址。模型名更新很快，以服务商当前文档为准
const PRESETS = [
  [L('自己的服务器（llama.cpp、vLLM、LM Studio）'), { baseUrl: 'http://', contextTokens: 32768, maxOutputTokens: 6000, concurrency: 1 }, true],
  [L('自己的服务器（Ollama）'), { api: 'ollama', baseUrl: 'http://', contextTokens: 16384, maxOutputTokens: 4000, concurrency: 1 }, true],
  ['DeepSeek', { baseUrl: 'https://api.deepseek.com/v1' }],
  [L('通义千问'), { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }],
  ['OpenAI', { baseUrl: 'https://api.openai.com/v1' }],
  ['Claude', { baseUrl: 'https://api.anthropic.com/v1' }],
  ['Gemini', { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' }],
  [L('其他 OpenAI 兼容服务'), { baseUrl: 'https://' }, true],
];

const showModels = () => page(async () => { const [{ models, books }, usage] = await Promise.all([loadState(), api('GET', '/usage')]); return { models, usage, books: books.filter((b) => b.chunks > 0 || b.lessons.total).map((b) => ({ id: b.id, title: b.title, kind: isTopic(b) ? 'course' : 'book' })), working: books.some((b) => b.job?.type === 'generate' && active(b)) }; }, ({ models, usage, books, working }) => [
  h('div', { class: 'row between head' }, h('h1', {}, L('模型')), h('button', { class: 'primary', onclick: () => modelDialog() }, L('添加模型'))),
  models.length ? h('div', { class: 'stack' }, models.map((m) => h('div', { class: 'panel row between' },
    h('div', {}, h('h2', {}, m.name), h('p', { class: 'small muted' }, L`${m.model}，${m.baseUrl}${m.hasKey ? L('，已存密钥') : ''}`, m.vision !== null && ' ', m.vision !== null && h('span', { class: 'tag' }, m.vision ? L('能看图') : L('不能看图')))),
    h('div', { class: 'row' }, h('button', { onclick: () => modelDialog(m) }, L('修改')),
      h('button', { class: 'danger', onclick: () => confirmBox(L('删除这个模型？'), L`“${m.name}”的设置和密钥会被删除。已经写好的课程不受影响。`, L('删除'), async () => { await api('DELETE', `/models/${m.id}`); route(); }) }, L('删除'))))))
    : h('div', { class: 'empty' }, h('h2', {}, L('还没有模型')), h('p', { class: 'muted' }, L('可以接入家里服务器上的模型，或 DeepSeek、OpenAI 等在线服务。可以添加多个，安排课程时再选。'))),
  usageSection(usage, books, working),
], { busy: (d) => d.working });

// ---------- Token 用量 ----------

const day0 = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d; };
const week0 = (t) => { const d = day0(t); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return d; }; // 周一开始
const month0 = (t) => { const d = day0(t); d.setDate(1); return d; };
const md = (d) => d.toLocaleDateString(LOCALE, { month: 'short', day: 'numeric' });
const PERIOD = {
  day: [L('按日'), day0, (d) => year(d) + md(d)],
  week: [L('按周'), week0, (d) => { const e = new Date(d); e.setDate(e.getDate() + 6); return [`${year(d) + md(d)} – `, h('wbr'), md(e)]; }],
  month: [L('按月'), month0, (d) => d.toLocaleDateString(LOCALE, { year: 'numeric', month: 'long' })],
};
const EARLIER = L('加入统计之前');
const int = (n) => n.toLocaleString(LOCALE);
const short = (n) => (n >= 1e8 && lang === 'zh' ? L`${(n / 1e8).toFixed(2)} 亿` : wan(n)); // 鼠标停在数字上可看准确值
const year = (d) => (d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()} `);
const sumUp = (rows) => rows.reduce((a, r) => ({ input: a.input + r.input, output: a.output + r.output, all: a.all + r.input + r.output }), { input: 0, output: 0, all: 0 });
const byModel = (rows) => [...Map.groupBy(rows, (r) => r.key).values()].map((list) => ({ name: list[0].model, list, sum: sumUp(list) })).sort((a, b) => b.sum.all - a.sum.all);
let usageBy = 'book';

/** books：已导入的书和课；working：正在安排课程，这时页面自动更新。 */
function usageSection(rows, books, working) {
  const clock = () => L`${new Date().toLocaleTimeString(LOCALE, { hour12: false })} 更新`;
  const title = h('div', { class: 'row between' },
    h('div', {}, h('h2', {}, L('Token 用量')), h('p', { class: 'small muted' }, L('所有用户合在一起，按模型分开统计。一周从周一开始。'))),
    h('div', { class: 'row' }, h('span', { class: 'small muted num', id: 'usage-time', role: 'status' }, working ? L('正在安排课程，自动更新') : clock()),
      h('button', { onclick: act(async () => { await refresh(); const t = document.getElementById('usage-time'); if (t) t.textContent = clock(); }) }, L('刷新'))));
  if (!rows.length) return h('section', { class: 'usage stack' }, title, h('p', { class: 'muted' }, L('还没有用量。导入书和普通识别不用 AI 模型；安排课程、用 AI 识别原页、精讲或翻译后会显示在这里。')));
  const now = Date.now();
  const spans = [[L('今天'), day0(now)], [L('本周'), week0(now)], [L('本月'), month0(now)], [L('总计'), 0]];
  const line = (name, list, head) => h('tr', { class: head ? 'sum' : '' }, h('th', { scope: 'row' }, name), spans.map(([, from]) => { const s = sumUp(list.filter((r) => r.at >= from)); return h('td', { title: L`入 ${int(s.input)}，出 ${int(s.output)}，合计 ${int(s.all)}` }, short(s.all), h('span', { class: 'small muted' }, L`入 ${short(s.input)}`), h('span', { class: 'small muted' }, L`出 ${short(s.output)}`)); }));
  const models = byModel(rows);
  const detail = h('div', { class: 'stack' });
  const draw = (by, full) => { usageBy = by; detail.replaceChildren(...usageDetail(rows, books, by, full, () => draw(by, true))); };
  draw(usageBy);
  return h('section', { class: 'usage stack' }, title,
    h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, L('模型')), spans.map(([x]) => h('th', { scope: 'col' }, x)))),
      h('tbody', {}, models.map((m) => line(m.name, m.list)), models.length > 1 && line(L('全部模型'), rows, true)))),
    h('fieldset', {}, h('legend', {}, L('明细')), h('div', { class: 'choices' }, [['book', L('按书')], ['course', L('按课')], ...Object.entries(PERIOD).map(([k, [x]]) => [k, x])].map(([k, x]) =>
      h('label', {}, h('input', { type: 'radio', name: 'usage-by', value: k, checked: k === usageBy, onchange: () => draw(k) }), h('span', {}, x))))),
    detail,
    h('p', { class: 'small muted' }, L('数字是约数，鼠标停在上面可以看准确值。入是发给模型的内容，出是模型写的内容（包括思考）。不合格重写的也计入；中途暂停而没写完的那一次不计入。'),
      rows.some((r) => !r.at) && L`“${EARLIER}”是从已保存的结果里补算的，没有具体日期，只计入总计。`,
      rows.some((r) => r.estimated) && L('有的模型服务没有报告用量，这部分是估算值。')));
}

function usageDetail(rows, books, by, full, more) {
  let groups, note, none = null;
  const nameOf = (r) => (r.kind === 'ask' ? L('首页提问（几本书一起）') : `${r.title}${r.deleted ? L('（已删除）') : ''}`);
  if (PERIOD[by]) {
    const [, start, label] = PERIOD[by];
    groups = [...Map.groupBy(rows, (r) => (r.at ? +start(r.at) : 0))].sort(([a], [b]) => b - a).map(([k, list]) => ({ name: k ? label(new Date(k)) : EARLIER, list }));
  } else {
    const list = rows.filter((r) => r.kind === by || (by === 'book' && r.kind === 'ask'));
    note = by === 'book' ? L('这里是单独给一本书安排课程、识别原页、精讲和翻译用掉的。放在课里一起安排的，算在课上。') : L('一门课从读书到写课的全部用量。单本书已经读过、直接拿来用的部分不重复计算。');
    groups = [...Map.groupBy(list, (r) => r.item).values()].map((l) => ({ name: nameOf(l.at(-1)), list: l, all: sumUp(l).all })).sort((a, b) => b.all - a.all);
    const idle = books.filter((b) => b.kind === by && !list.some((r) => r.item === b.id));
    if (idle.length) none = h('p', { class: 'small muted' }, L`还没有用量：${idle.slice(0, 20).map((b) => named(b.title)).join(COMMA)}${idle.length > 20 ? L` 等 ${idle.length} 项` : ''}。导入书和普通识别不用 AI 模型，安排课程、用 AI 识别原页、精讲或翻译后才会有。`);
    if (!groups.length) return [none ?? h('p', { class: 'muted' }, by === 'book' ? L('还没有单独给书安排过课程。') : L('还没有给课安排过课程。'))];
  }
  const shown = full ? groups : groups.slice(0, 30);
  const cells = (s) => [s.input, s.output, s.all].map((n) => h('td', { title: int(n) }, short(n)));
  return [
    note && h('p', { class: 'small muted' }, note),
    h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, [{ book: L('书'), course: L('课') }[by] ?? L('时间'), L('模型'), L('入'), L('出'), L('合计')].map((x, i) => h('th', { scope: 'col', class: i === 1 ? 'name' : '' }, x)))),
      h('tbody', {}, shown.map((g) => {
        const models = byModel(g.list), many = models.length > 1;
        return [...models.map((m, i) => h('tr', { class: i ? 'more' : '' }, i === 0 && h('th', { scope: 'rowgroup', rowspan: models.length + (many ? 1 : 0) }, g.name), h('td', { class: 'name' }, m.name), cells(m.sum))),
          many && h('tr', { class: 'more sum' }, h('td', { class: 'name' }, L('小计')), cells(sumUp(g.list)))];
      })))),
    groups.length > shown.length && h('div', {}, h('button', { onclick: more }, L`显示全部 ${groups.length} 项`)),
    none,
  ].filter(Boolean);
}

function modelDialog(m) {
  const v = m ?? { contextTokens: 64000, maxOutputTokens: 8000, concurrency: 3 };
  const field = (label, name, props, hint) => h('label', {}, h('span', {}, label), h('input', { name, value: v[name] ?? '', required: true, autocomplete: 'off', ...props }), hint && h('span', { class: 'small muted' }, hint));
  const result = h('div', { role: 'status' });
  const read = () => Object.fromEntries(new FormData(form));
  const form = h('form', { onsubmit: act(async () => { await api(m ? 'PUT' : 'POST', m ? `/models/${m.id}` : '/models', read()); d.close(); route(); }) },
    !m && h('label', {}, h('span', {}, L('服务')), h('select', { onchange: (e) => {
      const [name, p, unnamed] = PRESETS[e.target.value] ?? [];
      if (!p) return;
      for (const [k, x] of Object.entries({ api: '', contextTokens: 64000, maxOutputTokens: 8000, concurrency: 3, ...p })) form.elements[k].value = x;
      form.elements.name.value = unnamed ? '' : name;
    } }, h('option', { value: '' }, L('请选择')), PRESETS.map(([t], i) => h('option', { value: i }, t)))),
    field(L('名称'), 'name', { placeholder: L('自己认得就行') }),
    field(L('服务地址'), 'baseUrl', { placeholder: 'http://192.168.1.10:8080/v1' }, L('一般以 /v1 结尾；Ollama 只写到端口')),
    field(L('模型名'), 'model', { placeholder: L('以服务商文档为准') }),
    field(L('密钥'), 'apiKey', { type: 'password', required: false, value: '', autocomplete: 'new-password', placeholder: m?.hasKey ? L('已保存，不改就留空') : L('没有就留空') }, L('保存在你自己的服务器上，网页里不会再显示。改了服务地址需要重新填写。')),
    h('label', {}, h('span', {}, L('接口类型')), h('select', { name: 'api' }, h('option', { value: '' }, L('OpenAI 兼容')), h('option', { value: 'ollama', selected: v.api === 'ollama' }, 'Ollama'))),
    h('div', { class: 'cols' },
      field(L('上下文长度'), 'contextTokens', { type: 'number', min: 4096 }),
      field(L('最大输出'), 'maxOutputTokens', { type: 'number', min: 1000 }),
      field(L('同时请求数'), 'concurrency', { type: 'number', min: 1, max: 16 })),
    h('p', { class: 'small muted' }, L('上下文长度不要超过模型或服务器的实际设置。自己的服务器建议同时请求数填 1。')),
    result,
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, L('保存')),
      h('button', { type: 'button', onclick: act(async () => {
        if (!form.reportValidity()) return;
        result.replaceChildren(h('p', { class: 'muted' }, L('正在测试，本地模型第一次加载可能要一两分钟…')));
        try { const r = await api('POST', '/models/test', { ...read(), id: m?.id }); result.replaceChildren(...[h('p', { class: 'note ok' }, L`可以使用，${r.seconds.toFixed(1)} 秒回答。`, r.vision && L('也能看图，可以用来识别原页。')), r.vision === false && h('p', { class: 'note' }, L('提醒：这个模型没有 OCR（看图）功能，不能用来识别原页。排课、写课和提问不受影响。'))].filter(Boolean)); }
        catch (e) { if (!e.auth) result.replaceChildren(h('p', { class: 'note bad' }, e.message)); }
      }) }, L('测试')), cancel()));
  const d = dialog(m ? L('修改模型') : L('添加模型'), form);
}

// ---------- 界面语言 ----------

document.documentElement.lang = LOCALE;
document.querySelector('.brand span').textContent = BRAND;
for (const [a, text] of [['courses', L('课')], ['books', L('书')], ['ask', L('提问')], ['models', L('模型')], ['account', L('账号')]]) document.querySelector(`nav a[href="#/${a}"]`).textContent = text;
document.getElementById('logout').textContent = L('退出');
const $look = document.getElementById('look');
$look.title = L('外观：背景颜色和字体大小');
$look.setAttribute('aria-label', $look.title);
$look.addEventListener('click', lookDialog);
const $lang = document.getElementById('lang');
$lang.textContent = lang === 'zh' ? 'English' : [.../中文/.source].join('');
$lang.lang = lang === 'zh' ? 'en' : 'zh-CN';
$lang.addEventListener('click', act(async () => { await beforeLeave?.(); setLang(lang === 'zh' ? 'en' : 'zh'); location.reload(); }));

route();
