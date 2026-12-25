const $ = id => document.getElementById(id);
const nav = [...document.querySelectorAll('nav a')];
const mobile = matchMedia('(max-width: 860px)');
const selected = new Set();
const accountKey = 'cfbed-accounts';
const viewModeKey = 'cfbed-gallery-view';
const pageSizeKey = 'cfbed-page-size';
const pageSizeOptions = [12, 24, 48, 100];
let session, view, stats, group = '';
let statsDirty = false;
let currentLinks = [], linksMaxCount = null, linksTotalCount = null;
let linksLoading = false, linksLoaded = false, linksRequestVersion = 0;
let currentUsers = [], usersLoading = false, usersLoaded = false;
let galleryView = 'grid';
let pageSize = 24;
let galleryMode = 'page';
let currentPage = 1, totalPages = 1, totalItems = 0;
let galleryTruncated = false;
let cursorHistory = [null];
let cursorNext = null;
let cursorFromTruncation = false;
let currentItems = [];
let activeDetailKey = '', activeHash = '';
let detailVersion = 0;
let steppingDetailVersion = 0;
let searchTimer, noticeTimer, loginRequest, healthTimer;
let listVersion = 0, statsVersion = 0, settingsVersion = 0, usersVersion = 0;
let pendingCliCode = '';
let accounts = [];

try {
  const savedView = localStorage.getItem(viewModeKey);
  if (savedView === 'grid' || savedView === 'list') galleryView = savedView;
  const savedSize = Number(localStorage.getItem(pageSizeKey));
  if (pageSizeOptions.includes(savedSize)) pageSize = savedSize;
} catch {}
$('page-size').value = String(pageSize);

function el(tag, cls = '', ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children);
  return node;
}
function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#i-' + id);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}
function button(label, action, cls = 'button', symbol) {
  const b = el('button', cls);
  b.type = 'button';
  if (symbol) b.append(icon(symbol));
  if (!b.classList.contains('icon')) b.append(label);
  else {
    b.title = label;
    b.setAttribute('aria-label', label);
  }
  b.addEventListener('click', () => run(action, b));
  return b;
}
function badge(label, cls = '') {
  return el('span', 'badge ' + cls, label);
}
function empty(title, note = '', symbol = 'gallery') {
  return el('div', 'empty', icon(symbol), el('strong', '', title), el('p', '', note));
}
function notice(message, error = false) {
  const toast = $('toast');
  (document.querySelector('#confirmation[open], #modal[open], #upload-dialog[open]') || document.body).append(toast);
  toast.classList.toggle('error', error);
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { toast.hidden = true; }, error ? 5500 : 2800);
}
async function run(task, control) {
  if (control) control.disabled = true;
  try { await task(); }
  catch (err) {
    if (err.name !== 'AbortError') notice(err.message, true);
  } finally {
    if (control) control.disabled = false;
  }
}
function submit(form, action) {
  form.addEventListener('submit', event => {
    event.preventDefault();
    const control = event.submitter || form.querySelector('button:not([type="button"])');
    if (!control?.disabled) run(() => action(form), control);
  });
}
function modal(title, content, style = '', titleBadges = null, headerTools = null) {
  const titleEl = $('modal-title');
  titleEl.replaceChildren(el('span', 'clip', title));
  if (titleBadges) titleEl.append(titleBadges);
  const toolsEl = $('modal-tools');
  if (headerTools) {
    toolsEl.replaceChildren(headerTools);
    toolsEl.hidden = false;
  } else {
    toolsEl.replaceChildren();
    toolsEl.hidden = true;
  }
  if (style !== 'detail') activeDetailKey = '';
  $('modal-body').replaceChildren(content);
  $('modal').className = style;
  if (!$('modal').open) $('modal').showModal();
}
function confirmAction(title, message, label, task, extraNode = null) {
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = message;
  $('confirm-extra').replaceChildren(...(extraNode ? [extraNode] : []));
  $('confirm').textContent = label;
  $('confirm').onclick = () => run(async () => {
    await task();
    $('confirmation').close();
  }, $('confirm'));
  $('confirmation').showModal();
}
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
document.querySelectorAll('dialog').forEach(dialog => {
  let backdropDown = false;
  dialog.addEventListener('pointerdown', event => {
    backdropDown = event.target === dialog;
  });
  dialog.addEventListener('click', event => {
    if (backdropDown && event.target === dialog) {
      if (dialog === $('upload-dialog') && uploading) return;
      dialog.close();
    }
    backdropDown = false;
  });
  dialog.addEventListener('close', () => {
    closeCustomSelects();
    if (dialog.contains($('toast'))) document.body.append($('toast'));
    if (dialog === $('modal') && !dialog.open) {
      detailVersion++;
      activeDetailKey = '';
      $('modal-tools').replaceChildren();
      $('modal-tools').hidden = true;
      $('modal-body').replaceChildren();
    }
    if (dialog === $('confirmation') && !dialog.open) $('confirm-extra').replaceChildren();
  });
});

// Custom crafted dropdowns replacing unstyled OS <select> menus
const openSelectMenus = new Set();
function closeCustomSelects(except = null) {
  for (const closeFn of [...openSelectMenus]) {
    if (closeFn !== except) closeFn();
  }
}
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('.cselect, .cselect-menu')) closeCustomSelects();
});
window.addEventListener('resize', () => closeCustomSelects());
window.addEventListener('scroll', () => closeCustomSelects(), true);

function enhanceSelect(select) {
  if (select.dataset.enhanced) return;
  select.dataset.enhanced = '1';
  const wrap = el('div', 'cselect');
  select.parentNode.insertBefore(wrap, select);
  wrap.append(select);

  const labelSpan = el('span', 'clip');
  const trigger = el('button', 'cselect-btn', labelSpan, icon('down'));
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  wrap.append(trigger);

  let menu = null;
  const syncLabel = () => {
    const opt = select.options[select.selectedIndex] || select.options[0];
    labelSpan.textContent = opt ? opt.textContent : '';
    trigger.disabled = select.disabled || Boolean(select.closest('fieldset:disabled'));
  };
  const closeMenu = () => {
    if (!menu) return;
    menu.remove();
    menu = null;
    trigger.setAttribute('aria-expanded', 'false');
    openSelectMenus.delete(closeMenu);
  };
  const openMenu = () => {
    closeCustomSelects(closeMenu);
    menu = el('div', 'cselect-menu');
    menu.setAttribute('role', 'listbox');
    for (const opt of select.options) {
      const item = el('button', 'cselect-opt', el('span', 'clip', opt.textContent), icon('check'));
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(opt.value === select.value));
      item.addEventListener('click', () => {
        select.value = opt.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        syncLabel();
        closeMenu();
        trigger.focus();
      });
      menu.append(item);
    }
    const host = trigger.closest('dialog') || document.body;
    host.append(menu);
    const rect = trigger.getBoundingClientRect();
    menu.style.minWidth = Math.max(rect.width, 132) + 'px';
    menu.style.left = Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8) + 'px';
    const below = window.innerHeight - rect.bottom;
    if (below < menu.offsetHeight + 12 && rect.top > menu.offsetHeight + 12) {
      menu.style.top = (rect.top - menu.offsetHeight - 4) + 'px';
    } else {
      menu.style.top = (rect.bottom + 4) + 'px';
    }
    trigger.setAttribute('aria-expanded', 'true');
    openSelectMenus.add(closeMenu);
  };

  trigger.addEventListener('click', () => {
    if (menu) closeMenu();
    else openMenu();
  });
  trigger.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu) {
      event.stopPropagation();
      closeMenu();
    }
  });
  select.addEventListener('change', syncLabel);
  const form = select.closest('form');
  if (form) form.addEventListener('reset', () => requestAnimationFrame(syncLabel));
  syncLabel();
}
document.querySelectorAll('select').forEach(enhanceSelect);
async function copy(value, msg = '已复制') {
  try { await navigator.clipboard.writeText(value); }
  catch {
    const input = el('textarea');
    input.value = value;
    (document.querySelector('dialog[open]') || document.body).append(input);
    input.select();
    const ok = document.execCommand('copy');
    input.remove();
    if (!ok) throw new Error('复制失败，请允许浏览器访问剪贴板。');
  }
  if (msg) notice(msg);
}
function shellSingleQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}
function cliLoginCommand(url, token) {
  return `cfbed login ${url} --token ${shellSingleQuote(token)}`;
}
function result(url, label) {
  const input = el('input', 'grow');
  input.readOnly = true;
  input.value = url;
  input.setAttribute('aria-label', label);
  input.addEventListener('click', () => input.select());
  return el('div', 'row result', input, button('复制' + label, () => copy(url), 'icon', 'copy'));
}
function bytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${Number(n.toFixed(i ? 2 : 0))} ${units[i]}`;
}
function bytesMiB(n) {
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return `${n} B`;
}
const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false });
const shortDate = value => new Date(value).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
const number = n => n.toLocaleString('zh-CN');
const isAdmin = () => session?.actor.role === 'admin';
const linksAllowed = () => isAdmin() || (session?.actor.maxLinks ?? 0) !== 0;
const roleName = (role, source) => role === 'admin' ? '管理员' : source === 'github' ? 'GitHub 协作者' : '协作者';
const objectPath = key => '/objects/' + key.split('/').map(encodeURIComponent).join('/');

function decodeBase64UrlJson(raw) {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - raw.length % 4) % 4);
    const bin = atob(padded);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(arr));
  } catch {
    return null;
  }
}
function webURL(raw) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('链接地址无效');
  return url;
}
function endpoint(raw) {
  const url = webURL(raw.trim() || location.origin);
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('节点地址仅需协议和主机名，请移除路径和参数。');
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname) && url.origin !== location.origin) {
    throw new Error('远程节点请使用 HTTPS 地址。');
  }
  return url.origin;
}
function setAvatar(host, name, avatarUrl) {
  host.replaceChildren();
  const initial = ([...(name || 'U')][0] || 'U').toUpperCase();
  if (avatarUrl && /^https:\/\//.test(avatarUrl)) {
    const img = el('img');
    img.src = avatarUrl;
    img.alt = name || '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => { host.textContent = initial; }, { once: true });
    host.append(img);
  } else {
    host.textContent = initial;
  }
}

// Session-bound requests are cancelled on logout, including pending searches.
async function api(path, method = 'GET', data, account = session, extraHeaders = null) {
  const headers = { Authorization: 'Bearer ' + account.token };
  let body = data;
  if (data instanceof Blob) {
    headers['Content-Type'] = data.type || 'application/octet-stream';
  } else if (data && !(data instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(data);
  }
  if (extraHeaders) {
    Object.assign(headers, extraHeaders);
  }
  const { signal } = account.controller;
  let res;
  try {
    res = await fetch(account.url + '/api' + path, { method, headers, body, signal, redirect: 'error', credentials: 'omit' });
  } catch (err) {
    signal.throwIfAborted();
    throw new Error('无法连接节点，请检查地址、网络和跨域设置。', { cause: err });
  }
  const json = await res.json().catch(() => null);
  signal.throwIfAborted();
  if (res.status === 401 && account === session) {
    removeAccount(account);
    $('login-error').textContent = '凭据已失效，请重新登录。';
    throw new DOMException('', 'AbortError');
  }
  if (!res.ok || !json?.ok) throw new Error(res.status === 401 ? '密码或密钥无效，或账号已停用。' : json?.error || `节点响应异常（${res.status}）`);
  return json;
}
function saveAccounts() {
  try { localStorage.setItem(accountKey, JSON.stringify(accounts)); }
  catch { notice('无法写入浏览器存储，本次修改仅在当前页面生效。', true); }
}
function drawer(open = false) {
  const show = open && mobile.matches;
  $('sidebar').inert = mobile.matches && !show;
  $('scrim').hidden = !show;
  document.querySelector('main').inert = show;
  $('menu').setAttribute('aria-expanded', String(show));
  if (show) $('close-menu').focus();
}
$('menu').addEventListener('click', () => drawer(true));
for (const id of ['close-menu', 'scrim']) $(id).addEventListener('click', () => drawer());
mobile.addEventListener('change', () => drawer());

async function checkLoginNodeHealth(rawUrl = '') {
  let targetOrigin;
  try { targetOrigin = endpoint(rawUrl); }
  catch { $('github-login-wrap').hidden = true; return; }
  try {
    const res = await fetch(targetOrigin + '/api/health', { credentials: 'omit' });
    const data = await res.json().catch(() => null);
    const enabled = Boolean(res.ok && data?.ok && data?.githubOAuth);
    $('github-login-wrap').hidden = !enabled;
    if (enabled) {
      const href = targetOrigin + '/api/auth/github/start' +
        (pendingCliCode ? '?cli_code=' + encodeURIComponent(pendingCliCode) : '');
      $('github-login-btn').href = href;
    }
  } catch {
    $('github-login-wrap').hidden = true;
  }
}

function resetGalleryPaging(page = 1) {
  galleryMode = 'page';
  currentPage = page;
  totalPages = 1;
  totalItems = 0;
  galleryTruncated = false;
  cursorHistory = [null];
  cursorNext = null;
  cursorFromTruncation = false;
}
function hasNextPage() {
  return galleryMode === 'cursor' ? Boolean(cursorNext) : currentPage < totalPages;
}
function resetSession() {
  session?.controller.abort();
  session = stats = view = null;
  statsDirty = false;
  currentLinks = [];
  linksMaxCount = null;
  linksTotalCount = null;
  linksLoading = false;
  linksLoaded = false;
  linksRequestVersion++;
  currentUsers = [];
  usersLoading = false;
  usersLoaded = false;
  group = '';
  resetGalleryPaging(1);
  currentItems = [];
  activeDetailKey = '';
  activeHash = '';
  clearTimeout(searchTimer);
  drawer();
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  for (const id of ['grid','link-list','groups','users','capacity','local-accounts','stats','suggestions','new-link','saved-login','modal-body','modal-tools','pager-nav']) $(id).replaceChildren();
  for (const id of ['create-link','policy','collab-policy','create-user','login']) $(id).reset();
  $('login-error').textContent = $('search').value = $('pager-summary').textContent = '';
  $('custom').open = false;
  $('new-link').hidden = true;
  $('member-notice').hidden = true;
  $('links-quota-bar').hidden = true;
  $('pagination').hidden = true;
  $('modal-tools').hidden = true;
  $('login-docs').href = '/api.md';
  $('node-url').placeholder = location.origin;
  $('toast').hidden = true;
  clearSelection();
}
function showLogin(add = false) {
  delete document.documentElement.dataset.auth;
  loginRequest?.abort();
  resetSession();
  document.body.classList.remove('connected');
  $('sidebar').hidden = $('workspace').hidden = $('upload').hidden = $('search-field').hidden = true;
  $('welcome').hidden = false;
  $('custom').open = add;
  $('cli-login-banner').hidden = !pendingCliCode;
  $('saved-login').hidden = accounts.length === 0;
  renderAccounts($('saved-login'));
  document.title = 'cfbed · 图床管理';
  checkLoginNodeHealth($('node-url').value);
  if (add) $('token').focus();
}
function removeAccount(account) {
  accounts = accounts.filter(a => a.id !== account.id);
  saveAccounts();
  if (account.id === session?.id) showLogin();
  else if (session) {
    renderAccounts($('local-accounts'));
    if ($('modal').open) renderAccounts($('modal-body'));
  } else showLogin();
}
function askRemove(account) {
  const active = account.id === session?.id;
  confirmAction(active ? '退出登录' : '移除账号', `将从本机移除“${account.name}”的登录凭据，节点中的数据会保留。`, active ? '退出登录' : '移除', () => removeAccount(account));
}
function renderAccounts(host) {
  host.replaceChildren();
  for (const account of accounts) {
    const row = el('div', 'list-row', el('div', 'grow', el('strong', '', account.name),
      el('small', '', `${roleName(account.role, account.source)} · ${new URL(account.url).host}`)));
    if (account.id === session?.id) row.append(badge('当前', 'good'));
    else row.append(button(session ? '切换' : '登录', () => connect(account)));
    row.append(button('移除账号', () => askRemove(account), 'icon danger', 'trash'));
    host.append(row);
  }
  if (session) {
    const actions = el('div', 'row wrap',
      button('复制 CLI 登录命令', () => copy(cliLoginCommand(session.url, session.token), 'CLI 登录命令已复制'), 'button', 'terminal'),
      button('添加账号', () => showLogin(true), 'button', 'plus'));
    host.append(actions);
  }
}
$('accounts').addEventListener('click', () => {
  drawer();
  modal('账号与终端', '');
  renderAccounts($('modal-body'));
});
$('logout').addEventListener('click', () => { drawer(); askRemove(session); });
$('node-url').addEventListener('input', () => {
  try { $('login-docs').href = endpoint($('node-url').value) + '/api.md'; }
  catch { $('login-docs').href = '/api.md'; }
  clearTimeout(healthTimer);
  healthTimer = setTimeout(() => checkLoginNodeHealth($('node-url').value), 260);
});
$('node-url').addEventListener('invalid', () => { $('custom').open = true; });

function showCliApproveModal(code) {
  if (!session || !code) return;
  const cmdHint = el('p', 'muted', `将使用当前登录身份“${session.name}（${roleName(session.role, session.source)}）”授权正在等待的终端 CLI，授权后原终端会自动保存登录态。`);
  const actions = el('div', 'row push',
    button('取消', () => { pendingCliCode = ''; $('modal').close(); }, 'button'),
    button('确认授权终端', async () => {
      await api('/auth/cli/approve', 'POST', { code });
      pendingCliCode = '';
      $('modal').close();
      notice('已授权终端，可以回到终端继续操作');
    }, 'button primary', 'check'));
  modal('授权终端登录', el('div', 'stack', cmdHint, actions));
}

async function connect(account) {
  loginRequest?.abort();
  const controller = loginRequest = new AbortController();
  const url = endpoint(account.url);
  const info = await api('/whoami', 'GET', undefined, { url, token: account.token, controller });
  if (!['admin', 'member'].includes(info.actor?.role)) throw new Error('节点身份信息无效。');
  const role = info.actor.role;
  const source = info.actor.source || (role === 'admin' ? 'admin' : 'token');
  const id = url + '/' + (role === 'admin' ? 'admin' : info.actor.memberId || info.actor.name);
  const name = account.name ||
    (role === 'admin' && info.account !== 'default' && info.account) ||
    (role === 'member' ? (info.actor.displayName || info.actor.name.replace(/^u:/, '')) : new URL(url).hostname);
  const saved = { id, name, role, source, url, token: account.token, avatarUrl: info.actor.avatarUrl || '' };
  resetSession();
  loginRequest = null;
  delete document.documentElement.dataset.auth;
  session = { ...saved, controller, actor: info.actor, defaultGroup: info.defaultGroup };
  accounts = [saved, ...accounts.filter(a => a.id !== id)];
  saveAccounts();
  document.body.classList.add('connected');
  $('sidebar').hidden = $('workspace').hidden = false;
  $('welcome').hidden = true;
  $('docs').href = url + '/api.md';
  $('account-name').textContent = name;
  $('accounts').title = name + ' · ' + url;
  setAvatar($('avatar'), name, info.actor.avatarUrl);
  $('role').textContent = roleName(role, source) + (info.actor.allowedPrefix ? ' · ' + info.actor.allowedPrefix : '');
  $('member-notice').hidden = role === 'admin';
  $('group-nav').hidden = false;
  $('upload-hint').hidden = false;
  for (const a of nav) {
    const page = a.dataset.view;
    a.hidden = page === 'settings' ? role !== 'admin' :
      page === 'links' ? !linksAllowed() : false;
  }
  route({ initial: true });
  if (pendingCliCode) showCliApproveModal(pendingCliCode);
}
submit($('login'), async () => {
  $('login-error').textContent = '';
  try {
    await connect({ url: $('node-url').value, name: $('node-name').value.trim(), token: $('token').value.trim() });
  } catch (err) {
    if (err.name !== 'AbortError') $('login-error').textContent = err.message;
  }
});

function parseRouteHash() {
  const raw = location.hash || '#/gallery';
  const [pathPart, queryPart] = raw.split('?');
  const params = new URLSearchParams(queryPart || '');
  const rawPage = Number(params.get('page'));
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  return { path: pathPart || '#/gallery', group: params.get('group') || '', page };
}
function galleryHash(targetGroup, targetPage = 1) {
  const params = new URLSearchParams();
  if (targetGroup) params.set('group', targetGroup);
  if (targetPage > 1) params.set('page', String(targetPage));
  return params.size ? '#/gallery?' + params : '#/gallery';
}
function syncGalleryHash(targetGroup, targetPage, push = false) {
  const next = galleryHash(targetGroup, targetPage);
  if (location.hash !== next) {
    if (push) history.pushState(null, '', next);
    else history.replaceState(null, '', next);
  }
  activeHash = location.hash;
}
function route({ initial = false } = {}) {
  if (!session) return;
  drawer();
  if ($('modal').open && $('modal').classList.contains('detail')) $('modal').close();
  const parsed = parseRouteHash();
  const active = nav.find(a => !a.hidden && a.hash === parsed.path) || nav.find(a => !a.hidden);
  group = active.dataset.view === 'gallery' ? parsed.group : '';
  resetGalleryPaging(active.dataset.view === 'gallery' ? parsed.page : 1);
  const canonical = active.dataset.view === 'gallery' ? galleryHash(group, currentPage) : active.hash;
  if (location.hash !== canonical) history.replaceState(null, '', canonical);
  activeHash = location.hash;
  clearTimeout(searchTimer);
  listVersion++;
  linksRequestVersion++;
  linksLoading = false;
  view = active.dataset.view;
  for (const a of nav) {
    $(a.dataset.view).hidden = a !== active;
    if (a === active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  $('heading').textContent = active.textContent;
  document.title = `${active.textContent} · cfbed`;
  $('search').value = '';
  $('search').placeholder = view === 'gallery' ? '搜索文件名、路径或上传者' : '搜索短码、目标、备注或创建者';
  $('search-field').hidden = !(view === 'links' || view === 'gallery');
  $('upload').hidden = view !== 'gallery';
  $('workspace').scrollTop = 0;
  $('new-link').hidden = true;
  renderGroups();
  if (initial && view === 'gallery' && !group) {
    // 默认无筛选图库首屏直接附带 summary=1，一次扫桶同时填充图库和左侧分组/容量条
    run(() => loadGallery({ summary: true, fallbackStats: true }));
    return;
  }
  run(() => loadView());
  if (initial && view !== 'stats') {
    run(() => loadStats());
  }
}
function loadView(fresh = false) {
  if (view === 'gallery') {
    if (fresh && galleryMode === 'cursor') resetGalleryPaging(1);
    return loadGallery({ fresh });
  }
  if (view === 'links') return loadLinks();
  if (view === 'stats') return loadStats(fresh);
  if (view === 'settings') return loadSettings();
}
function chooseGroup(name) {
  const nextHash = galleryHash(name, 1);
  if (location.hash !== nextHash) location.hash = nextHash;
  else route();
}
function handleLocationChange() {
  if (!session) return;
  if (location.hash.startsWith('#cli_code=')) {
    const code = decodeURIComponent(location.hash.slice('#cli_code='.length)).split('&')[0] || '';
    history.replaceState(null, '', '#/gallery');
    activeHash = location.hash;
    if (code) {
      pendingCliCode = code;
      showCliApproveModal(code);
    }
    return;
  }
  if (location.hash === activeHash) return;
  route();
}
window.addEventListener('hashchange', handleLocationChange);
window.addEventListener('popstate', handleLocationChange);
document.querySelector('nav').addEventListener('click', event => {
  const a = event.target.closest('a');
  if (a?.dataset.view === 'gallery' && location.hash !== '#/gallery') return;
  if (a?.hash === location.hash) route();
});
$('refresh').addEventListener('click', () => run(() => {
  if (view === 'gallery') {
    if (galleryMode === 'cursor') resetGalleryPaging(1);
    if (!group && !$('search').value.trim()) {
      return loadGallery({ fresh: true, summary: true, fallbackStats: true });
    }
    return Promise.all([loadGallery({ fresh: true }), loadStats(true)]);
  }
  if (view === 'stats') return loadStats(true);
  return Promise.all([loadView(true), loadStats(true)]);
}, $('refresh')));
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  listVersion++;
  linksRequestVersion++;
  linksLoading = false;
  if (view === 'gallery') {
    resetGalleryPaging(1);
    $('pagination').hidden = true;
    syncGalleryHash(group, 1, false);
  }
  searchTimer = setTimeout(() => run(() => loadView()), 300);
});
document.addEventListener('keydown', event => {
  if ($('modal').open && $('modal').classList.contains('detail') && !$('confirmation').open) {
    if (!event.ctrlKey && !event.metaKey && !event.altKey &&
        !event.target.matches('input,textarea,select,[contenteditable]')) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        run(() => stepDetail(-1));
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        run(() => stepDetail(1));
        return;
      }
    }
  }
  if (document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape' && !$('scrim').hidden) { drawer(); $('menu').focus(); }
  if (event.key === '/' && !$('search-field').hidden && !event.ctrlKey && !event.metaKey &&
      !event.target.matches('input,textarea,select,[contenteditable]')) {
    event.preventDefault();
    drawer();
    $('search').focus();
  }
});

function renderGroups() {
  $('groups').replaceChildren();
  if (!stats) return;
  $('group-count').textContent = stats.groups.length;
  $('suggestions').replaceChildren(...stats.groups.map(g => new Option(g.name, g.name)));
  for (const g of [{ name: '', count: stats.totalObjects }, ...stats.groups]) {
    const b = button('', () => chooseGroup(g.name), 'group');
    const dot = g.name ? el('span', g.isPrivate ? 'dot private' : 'dot') : icon('layers');
    dot.title = g.isPrivate ? '私有路径' : '公开路径';
    b.append(dot, el('span', 'clip', g.name || '全部图片'), badge(number(g.count), 'push'));
    b.title = g.name || '全部图片';
    b.setAttribute('aria-pressed', String(view === 'gallery' && group === g.name));
    $('groups').append(b);
  }
}
function progress(percent, label, quota = true) {
  const bar = el('progress', quota && percent > 100 ? 'error' : quota && percent > 80 ? 'warning' : '');
  bar.max = 100;
  bar.value = Math.max(0, Math.min(percent, 100));
  bar.setAttribute('aria-label', label);
  return bar;
}
function renderCapacityWidget() {
  if (!stats) return;
  const host = $('capacity');
  if (session?.actor.role === 'member') {
    const limit = stats.memberQuotaBytes || 0;
    if (limit > 0) {
      const pct = Number(((stats.totalBytes / limit) * 100).toFixed(1));
      host.replaceChildren(
        el('div', 'row', el('strong', '', `${bytesMiB(stats.totalBytes)} / ${bytesMiB(limit)}`), el('span', 'push', pct + '%')),
        progress(pct, '个人空间配额'));
      if (pct >= 100) host.append(el('small', 'error', '已达到个人空间软限额'));
    } else {
      host.replaceChildren(
        el('div', 'row', el('strong', '', bytesMiB(stats.totalBytes)), el('span', 'push', '不限空间')));
    }
    return;
  }
  const { usedGb, quotaGb, usedPercent } = stats;
  host.replaceChildren(
    el('div', 'row', el('strong', '', `${usedGb.toFixed(2)} GB / ${quotaGb} GB`), el('span', 'push', usedPercent + '%')),
    progress(usedPercent, '已用容量'));
  if (usedPercent > 100) host.append(el('small', 'error', '已超出免费额度'));
}
function applySummary(summary) {
  if (!summary) return false;
  statsVersion++;
  stats = summary;
  renderGroups();
  renderCapacityWidget();
  return true;
}
function markStatsDirty() {
  statsVersion++;
  statsDirty = true;
  if (stats) delete stats.byExtension;
  if (view === 'stats' || !stats) run(() => loadStats(true));
}
async function loadStats(fresh = false) {
  const version = ++statsVersion;
  const needFresh = fresh || statsDirty;
  const hasFullStats = Boolean(stats && Array.isArray(stats.byExtension));
  if (!hasFullStats && view === 'stats') $('stats').replaceChildren(empty('正在读取统计…', '', 'stats'));
  try {
    const res = await api('/stats' + (needFresh ? '?fresh=1' : ''));
    if (version !== statsVersion) return;
    stats = res.stats;
    statsDirty = false;
    renderGroups();
    renderCapacityWidget();
    if (view === 'stats') renderStats();
  } catch (err) {
    if (err.name === 'AbortError' || version !== statsVersion) return;
    if (view === 'stats') $('stats').replaceChildren(empty('无法读取统计', err.message, 'stats'));
    else throw err;
  }
}
function distribution(title, rows, isGroup) {
  const card = el('div', 'card panel stack', el('h2', '', title));
  if (!rows.length) { card.append(el('small', '', '暂无文件')); return card; }
  const labels = isGroup ? ['分组', '路径权限'] : ['扩展名'];
  labels.push('文件数', '体积', '容量占比');
  const body = el('tbody');
  for (const item of rows) {
    const row = el('tr');
    if (isGroup) {
      row.append(el('td', '', button(item.name, () => chooseGroup(item.name), 'text-link')),
        el('td', '', item.isPrivate ? badge('私有', 'warning') : badge('公开', 'good')));
    } else row.append(el('td', '', item.ext || '无扩展名'));
    const percent = stats.totalBytes ? 100 * item.bytes / stats.totalBytes : 0;
    row.append(el('td', '', number(item.count)), el('td', '', bytes(item.bytes)),
      el('td', '', el('div', 'row', progress(percent, '容量占比', false), el('span', '', percent.toFixed(1) + '%'))));
    body.append(row);
  }
  card.append(el('div', 'table-wrap', el('table', '', el('thead', '', el('tr', '', ...labels.map(l => el('th', '', l)))), body)));
  return card;
}
function metric(title, value, limit = '', percent) {
  const card = el('div', 'card panel metric', el('div', 'row', title),
    el('div', 'value', value, el('span', '', limit)));
  if (percent !== undefined) {
    card.firstChild.append(el('strong', 'push', percent + '%'));
    card.append(progress(percent, title));
  }
  return card;
}
function renderStats() {
  const { usedGb, quotaGb, usedPercent, totalObjects, totalLinks, analytics, groups, byExtension, totalBytes, memberQuotaBytes } = stats;
  let capacity;
  if (session?.actor.role === 'member') {
    if (memberQuotaBytes > 0) {
      const pct = Number(((totalBytes / memberQuotaBytes) * 100).toFixed(1));
      capacity = metric('个人空间', bytesMiB(totalBytes), ' / ' + bytesMiB(memberQuotaBytes), pct);
      capacity.append(el('small', pct >= 100 ? 'error' : '', pct >= 100 ? '已达软限额，请清理旧文件或联系管理员' : '软限额内'));
    } else {
      capacity = metric('个人空间', bytesMiB(totalBytes), ' / 不限');
    }
  } else {
    capacity = metric('存储容量', usedGb.toFixed(2) + ' GB', ' / ' + quotaGb + ' GB', usedPercent);
    capacity.append(el('small', usedPercent > 100 ? 'error' : '', usedPercent > 100 ? '超出免费额度，仍可继续上传' :
      usedPercent > 80 ? '接近免费额度上限' : '免费额度内'));
  }
  $('stats').replaceChildren(el('div', 'metrics', capacity, metric('文件总数', number(totalObjects)), metric('短链总数', number(totalLinks))));
  if (analytics) $('stats').append(el('div', 'columns',
    metric('本月 Class A 操作', number(analytics.classAOps), ' / 1,000,000', analytics.classAPercent),
    metric('本月 Class B 操作', number(analytics.classBOps), ' / 10,000,000', analytics.classBPercent)));
  $('stats').append(el('small', '', `更新于 ${date(stats.generatedAt)}${stats.truncated ? ' · 仅统计了部分文件' : ''}`),
    distribution('按路径分组', groups, true), distribution('按文件扩展名', byExtension, false));
}

// Gallery and object actions
function syncViewButtons() {
  for (const btn of $('view-switch').querySelectorAll('[data-gallery-view]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.galleryView === galleryView));
  }
}
syncViewButtons();
$('view-switch').addEventListener('click', event => {
  const btn = event.target.closest('[data-gallery-view]');
  if (!btn) return;
  const next = btn.dataset.galleryView;
  if (next !== 'grid' && next !== 'list') return;
  if (next === galleryView) return;
  galleryView = next;
  try { localStorage.setItem(viewModeKey, galleryView); } catch {}
  syncViewButtons();
  if (view === 'gallery' && currentItems.length) renderGalleryItems();
});
$('page-size').addEventListener('change', () => {
  const next = Number($('page-size').value);
  if (!pageSizeOptions.includes(next) || next === pageSize) return;
  pageSize = next;
  try { localStorage.setItem(pageSizeKey, String(pageSize)); } catch {}
  if (view === 'gallery') {
    resetGalleryPaging(1);
    if (!$('search').value.trim()) syncGalleryHash(group, 1, false);
    run(() => loadGallery());
  }
});

function updateSelection() {
  $('selection').hidden = !selected.size;
  $('selected').textContent = `已选 ${selected.size} 项`;
  const pageSelectedCount = currentItems.filter(it => selected.has(it.key)).length;
  const allSelected = currentItems.length > 0 && pageSelectedCount === currentItems.length;
  $('select-page').hidden = !currentItems.length || allSelected;
  const master = $('select-all-page');
  if (master) {
    master.checked = allSelected;
    master.indeterminate = pageSelectedCount > 0 && !allSelected;
  }
}
function toggleSelectPage(selectAll) {
  let capped = false;
  if (selectAll) {
    for (const item of currentItems) {
      if (selected.has(item.key)) continue;
      if (selected.size >= 200) { capped = true; break; }
      selected.add(item.key);
    }
  } else {
    for (const item of currentItems) selected.delete(item.key);
  }
  for (const input of $('grid').querySelectorAll('input.item-check')) {
    input.checked = selected.has(input.dataset.key);
  }
  updateSelection();
  if (capped) notice('每批最多删除 200 个文件。', true);
}
function clearSelection() {
  selected.clear();
  for (const input of $('grid').querySelectorAll('input[type="checkbox"]')) {
    input.checked = false;
    input.indeterminate = false;
  }
  updateSelection();
}
$('select-page').addEventListener('click', () => toggleSelectPage(true));
$('clear').addEventListener('click', clearSelection);
function refreshObjects(resetPage = false, includeStats = true) {
  if (view === 'gallery') {
    if (resetPage && (currentPage !== 1 || galleryMode === 'cursor')) {
      resetGalleryPaging(1);
      if (!$('search').value.trim()) syncGalleryHash(group, 1, false);
    }
    if (includeStats && galleryMode === 'page' && !group && !$('search').value.trim()) {
      run(() => loadGallery({ fresh: true, summary: true, fallbackStats: true }));
      return;
    }
    run(() => loadGallery({ fresh: true }));
  }
  if (includeStats) run(() => loadStats(true));
}
function askDeleteObject(item, onDeleted) {
  confirmAction('删除文件', `确定永久删除“${item.key}”？`, '删除', async () => {
    await api(objectPath(item.key), 'DELETE');
    if (onDeleted) onDeleted();
    refreshObjects();
    notice('文件已删除');
  });
}
$('batch-delete').addEventListener('click', () => {
  const keys = [...selected];
  confirmAction('批量删除', `确定永久删除选中的 ${keys.length} 个文件？相关外链将失效。`, '确认删除', async () => {
    const res = await api('/objects/batch-delete', 'POST', { keys });
    refreshObjects();
    notice(`已删除 ${res.count} 个文件`);
  });
});
function preview(item, dimensions, compact = false) {
  const host = el(dimensions ? 'div' : 'button', compact ? 'preview thumb' : 'preview');
  if (!dimensions) {
    host.type = 'button';
    host.setAttribute('aria-label', '查看详情 ' + item.key);
    host.addEventListener('click', () => details(item));
  }
  function placeholder(text, symbol = 'file', extraCls = '') {
    const cls = extraCls ? 'placeholder ' + extraCls : 'placeholder';
    host.replaceChildren(compact
      ? el('div', cls, icon(symbol))
      : el('div', cls, icon(symbol), text));
  }
  // 列表/网格中已禁用对象直接显示占位符，避免发出必然 403 的图片/视频请求
  if (!dimensions && item.disabled) {
    placeholder('外链已禁用', 'file', 'is-disabled');
    return host;
  }
  if (item.contentType.startsWith('video/')) {
    if (!dimensions && compact) {
      placeholder('视频', 'video', 'is-video');
      return host;
    }
    let mediaUrl;
    try { mediaUrl = webURL(item.previewUrl || item.url).href; }
    catch { placeholder('预览地址无效', 'video', 'is-video'); return host; }

    const mountVideo = (autoplay = false) => {
      const video = el('video');
      video.preload = 'metadata';
      video.playsInline = true;
      if (dimensions) {
        video.controls = true;
      } else {
        video.muted = true;
        video.loop = true;
      }
      video.addEventListener('loadedmetadata', () => {
        if (dimensions) {
          const dur = Number.isFinite(video.duration) ? ` · ${video.duration.toFixed(1)}s` : '';
          dimensions.textContent = `${video.videoWidth} × ${video.videoHeight} px${dur}`;
        }
      });
      video.addEventListener('error', () => placeholder(item.disabled ? '外链已禁用' : '视频预览不可用', 'video', 'is-video'));
      video.src = mediaUrl;
      host.replaceChildren(video);
      if (autoplay) video.play().catch(() => {});
      return video;
    };

    if (dimensions) {
      mountVideo(false);
      return host;
    }

    placeholder('悬停预览视频', 'video', 'is-video');
    let video = null;
    const ensureLoaded = (play) => {
      if (!video) video = mountVideo(play);
      else if (play) video.play().catch(() => {});
    };
    host.addEventListener('mouseenter', () => ensureLoaded(true));
    host.addEventListener('focus', () => ensureLoaded(false));
    host.addEventListener('mouseleave', () => {
      if (!video) return;
      video.pause();
      try { video.currentTime = 0; } catch {}
    });
    return host;
  }
  if (!item.contentType.startsWith('image/')) {
    placeholder(item.key.includes('.') ? item.key.split('.').pop().toUpperCase() : item.contentType);
    return host;
  }
  const img = el('img');
  img.alt = fileName(item);
  img.decoding = 'async';
  if (!dimensions) img.loading = 'lazy';
  img.addEventListener('load', () => {
    if (dimensions) dimensions.textContent = `${img.naturalWidth} × ${img.naturalHeight} px`;
  });
  img.addEventListener('error', () => placeholder(item.disabled ? '外链已禁用' : '预览不可用'));
  try { img.src = webURL(item.previewUrl || item.url).href; }
  catch { placeholder('预览地址无效'); return host; }
  host.append(img);
  return host;
}
function flags(item) {
  const status = el('div', 'row');
  if (item.contentType.startsWith('video/')) status.append(badge('视频'));
  else if (item.contentType === 'image/gif') status.append(badge('GIF'));
  if (item.effectiveVisibility === 'private') status.append(badge('私有', 'warning'));
  if (item.disabled) status.append(badge('已禁用', 'error'));
  return status;
}
const fileName = item => item.originalName || item.key.split('/').pop();
function makeItemCheckbox(item) {
  const check = el('input', 'item-check');
  check.type = 'checkbox';
  check.dataset.key = item.key;
  check.checked = selected.has(item.key);
  check.setAttribute('aria-label', '选择 ' + item.key);
  check.addEventListener('change', () => {
    if (check.checked && selected.size >= 200) {
      check.checked = false;
      notice('每批最多删除 200 个文件。', true);
      return;
    }
    if (check.checked) selected.add(item.key);
    else selected.delete(item.key);
    updateSelection();
  });
  return check;
}
function tile(item) {
  const card = el('article', 'card tile', preview(item));
  card.append(makeItemCheckbox(item));
  const status = flags(item);
  status.className = 'flags';
  const name = button(fileName(item), () => details(item), 'clip');
  name.title = fileName(item);
  const key = el('small', 'clip', item.key);
  key.title = item.key;
  card.append(status, el('div', 'tile-info', name, key,
    el('div', 'row', el('span', 'grow clip', bytes(item.size)),
      button('复制直链', () => copy(item.url), 'icon', 'link'),
      button(item.contentType.startsWith('video/') ? '复制 PR 视频标签' : '复制 Markdown', () => copy(mediaMarkdown(item)), 'icon', 'md'),
      button('查看详情', () => details(item), 'icon', 'external'))));
  return card;
}
function mediaRow(item) {
  const nameBtn = button(fileName(item), () => details(item), 'clip media-name');
  nameBtn.title = fileName(item);
  const status = flags(item);
  status.className = 'media-badges';
  const nameRow = el('div', 'media-name-row', nameBtn);
  if (status.childElementCount) nameRow.append(status);

  const keyEl = el('small', 'clip media-key', item.key);
  keyEl.title = item.key;
  const mobileMeta = el('small', 'clip media-mobile-meta', `${bytes(item.size)} · ${shortDate(item.uploaded)}`);

  const groupBtn = button(item.group, () => chooseGroup(item.group), 'clip text-link media-group-btn');
  groupBtn.title = '筛选分组 ' + item.group;

  const timeCell = el('div', 'media-time', el('span', '', shortDate(item.uploaded)), el('small', 'clip', item.owner));
  timeCell.title = `${date(item.uploaded)} · ${item.owner}`;

  const actions = el('div', 'media-actions',
    button('复制直链', () => copy(item.url), 'icon', 'link'),
    button(item.contentType.startsWith('video/') ? '复制 PR 视频标签' : '复制 Markdown', () => copy(mediaMarkdown(item)), 'icon', 'md'),
    button('查看详情', () => details(item), 'icon detail-trigger', 'external'),
    button('删除文件', () => askDeleteObject(item), 'icon danger', 'trash'));

  return el('article', 'media-row',
    makeItemCheckbox(item),
    preview(item, null, true),
    el('div', 'media-main', nameRow, keyEl, mobileMeta),
    el('div', 'media-group', groupBtn),
    el('div', 'media-size', bytes(item.size)),
    timeCell,
    actions);
}
function renderGalleryItems() {
  const grid = $('grid');
  const isList = galleryView === 'list';
  grid.classList.toggle('list-view', isList);
  if (!isList) {
    grid.replaceChildren(...currentItems.map(tile));
    updateSelection();
    return;
  }
  const selectAll = el('input');
  selectAll.type = 'checkbox';
  selectAll.id = 'select-all-page';
  selectAll.setAttribute('aria-label', '全选本页');
  selectAll.addEventListener('change', () => toggleSelectPage(selectAll.checked));

  const head = el('div', 'media-list-head',
    selectAll,
    el('span', 'col-file', '文件'),
    el('span', 'col-group', '分组'),
    el('span', 'col-size', '大小'),
    el('span', 'col-time', '上传时间'),
    el('span', 'col-actions', '操作'));

  grid.replaceChildren(el('div', 'card media-list', head, ...currentItems.map(mediaRow)));
  updateSelection();
}
function buildPageTokens(page, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = new Set([1, total, page - 1, page, page + 1]);
  if (page <= 3) { pages.add(2); pages.add(3); pages.add(4); }
  if (page >= total - 2) { pages.add(total - 3); pages.add(total - 2); pages.add(total - 1); }
  const sorted = [...pages].filter(p => p >= 1 && p <= total).sort((a, b) => a - b);
  const tokens = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) tokens.push('…');
    tokens.push(sorted[i]);
  }
  return tokens;
}
function renderPagination() {
  const host = $('pagination');
  if (galleryMode === 'cursor') {
    if (!currentItems.length && currentPage <= 1 && !cursorNext && !cursorFromTruncation) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    const prefixText = cursorFromTruncation ? '游标续读 · ' : '';
    $('pager-summary').textContent = currentItems.length
      ? `${prefixText}第 ${number(currentPage)} 页（本页 ${number(currentItems.length)} 项）`
      : `${prefixText}第 ${number(currentPage)} 页（本批无匹配）`;

    const prevBtn = el('button', 'button pager-step', icon('left'), el('span', 'pager-step-label', '上一页'));
    prevBtn.type = 'button';
    prevBtn.disabled = currentPage <= 1;
    prevBtn.addEventListener('click', () => run(() => goToPage(currentPage - 1), prevBtn));

    const nextBtn = el('button', 'button pager-step', el('span', 'pager-step-label', '下一页'), icon('right'));
    nextBtn.type = 'button';
    nextBtn.disabled = !cursorNext;
    nextBtn.addEventListener('click', () => run(() => goToPage(currentPage + 1), nextBtn));

    const label = el('span', 'pager-cursor-label', `第 ${number(currentPage)} 页`);
    const controls = [prevBtn, label, nextBtn];
    if (cursorFromTruncation) {
      const backBtn = button('返回按页浏览', () => {
        resetGalleryPaging(1);
        if (!$('search').value.trim()) syncGalleryHash(group, 1, false);
        return loadGallery();
      }, 'button subtle pager-extra');
      controls.unshift(backBtn);
    }
    $('pager-nav').replaceChildren(...controls);
    return;
  }

  if (totalItems <= 0 && !(galleryTruncated && cursorNext)) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const start = (currentPage - 1) * pageSize + 1;
  const end = start + currentItems.length - 1;
  const suffix = galleryTruncated ? '+' : '';
  const truncHint = galleryTruncated ? '（仅展示部分扫描结果）' : '';
  $('pager-summary').textContent = currentItems.length
    ? `第 ${number(start)}–${number(end)} 项，共 ${number(totalItems)}${suffix} 项${truncHint}`
    : `共 ${number(totalItems)}${suffix} 项${truncHint}`;

  const prevBtn = el('button', 'button pager-step', icon('left'), el('span', 'pager-step-label', '上一页'));
  prevBtn.type = 'button';
  prevBtn.disabled = currentPage <= 1;
  prevBtn.addEventListener('click', () => run(() => goToPage(currentPage - 1), prevBtn));

  const nextBtn = el('button', 'button pager-step', el('span', 'pager-step-label', '下一页'), icon('right'));
  nextBtn.type = 'button';
  nextBtn.disabled = currentPage >= totalPages;
  nextBtn.addEventListener('click', () => run(() => goToPage(currentPage + 1), nextBtn));

  const pagesWrap = el('div', 'row pager-pages');
  for (const token of buildPageTokens(currentPage, totalPages)) {
    if (token === '…') {
      const ell = el('span', 'pager-ellipsis', '…');
      ell.setAttribute('aria-hidden', 'true');
      pagesWrap.append(ell);
      continue;
    }
    const isActive = token === currentPage;
    const pBtn = el('button', 'button pager-num' + (isActive ? ' active' : ''), String(token));
    pBtn.type = 'button';
    if (isActive) pBtn.setAttribute('aria-current', 'page');
    else pBtn.addEventListener('click', () => run(() => goToPage(token), pBtn));
    pagesWrap.append(pBtn);
  }

  const compact = el('span', 'pager-compact', `${currentPage} / ${totalPages}`);
  const navChildren = [prevBtn, pagesWrap, compact, nextBtn];
  if (galleryTruncated && cursorNext) {
    navChildren.push(button('继续浏览后续', () => continueWithCursor(cursorNext), 'button pager-extra'));
  }
  $('pager-nav').replaceChildren(...navChildren);
}
async function continueWithCursor(startCursor) {
  if (!startCursor) return false;
  return loadGallery({
    mode: 'cursor',
    targetPage: 1,
    targetCursor: startCursor,
    fromTruncation: true,
  });
}
async function goToPage(targetPage, { pushHistory = true, preserveOnError = false, guard = null } = {}) {
  if (galleryMode === 'cursor') {
    if (targetPage < 1) return false;
    if (targetPage === currentPage) return false;
    let targetCursor;
    if (targetPage === currentPage + 1) {
      if (!cursorNext) return false;
      targetCursor = cursorNext;
    } else if (targetPage - 1 < cursorHistory.length) {
      targetCursor = cursorHistory[targetPage - 1];
    } else {
      return false;
    }
    return loadGallery({
      mode: 'cursor',
      targetPage,
      targetCursor,
      fromTruncation: cursorFromTruncation,
      preserveOnError,
      guard,
    });
  }
  const next = Math.max(1, Math.min(targetPage, totalPages));
  if (next === currentPage) return false;
  return loadGallery({
    mode: 'page',
    targetPage: next,
    pushHistory,
    preserveOnError,
    guard,
  });
}
async function loadGallery({
  fresh = false,
  summary = false,
  fallbackStats = false,
  mode = galleryMode,
  targetPage = currentPage,
  targetCursor = undefined,
  fromTruncation = cursorFromTruncation,
  pushHistory = false,
  preserveOnError = false,
  guard = null,
} = {}) {
  const version = ++listVersion;
  const account = session;
  const grid = $('grid');
  const query = $('search').value.trim();
  const wantSummary = Boolean(summary && mode !== 'cursor' && !group && !query);
  const summaryStatsVersion = (wantSummary || fallbackStats) ? ++statsVersion : null;
  $('group-name').textContent = group || '全部图片';
  if (!preserveOnError) {
    clearSelection();
    currentItems = [];
    grid.classList.remove('list-view');
    grid.replaceChildren(empty('正在加载…'));
    $('gallery-count').hidden = true;
    $('pagination').hidden = true;
    $('workspace').scrollTop = 0;
  }

  const params = new URLSearchParams();
  params.set('limit', String(pageSize));
  if (query) params.set('q', query);
  if (group) params.set('group', group);
  if (mode === 'cursor') {
    const reqCursor = targetCursor !== undefined ? targetCursor : cursorHistory[targetPage - 1];
    if (reqCursor) params.set('cursor', reqCursor);
  } else {
    params.set('page', String(targetPage));
    if (fresh) params.set('fresh', '1');
    if (wantSummary) params.set('summary', '1');
  }

  try {
    const res = await api('/objects?' + params);
    // 即使首屏加载期间用户立即触发搜索导致 listVersion 递增，只要仍属当前会话且未出现更新的统计/摘要请求，
    // 依然落地侧栏摘要（或回退 loadStats），避免左侧分组与容量条永久空白
    if (summaryStatsVersion !== null && account === session && summaryStatsVersion === statsVersion) {
      if (res.summary) {
        applySummary(res.summary);
      } else if (fallbackStats) {
        run(() => loadStats(fresh));
      }
    }
    if (version !== listVersion || (guard && !guard())) return false;

    if (preserveOnError) {
      clearSelection();
      $('workspace').scrollTop = 0;
    }

    const isLegacyCursor = mode === 'page' && typeof res.totalPages !== 'number';
    if (mode === 'cursor' || isLegacyCursor) {
      galleryMode = 'cursor';
      cursorFromTruncation = isLegacyCursor ? false : Boolean(fromTruncation);
      currentPage = isLegacyCursor ? 1 : targetPage;
      const usedCursor = isLegacyCursor ? null : (targetCursor !== undefined ? targetCursor : (cursorHistory[currentPage - 1] ?? null));
      if (isLegacyCursor) {
        cursorHistory = [null];
      } else if (cursorFromTruncation && currentPage === 1 && targetCursor) {
        cursorHistory = [usedCursor];
      } else {
        cursorHistory[currentPage - 1] = usedCursor;
      }
      cursorNext = res.nextCursor || null;
      currentItems = res.items;
      totalItems = res.items.length;
      totalPages = cursorNext ? currentPage + 1 : currentPage;
      galleryTruncated = Boolean(cursorNext);

      $('gallery-count').textContent = currentPage === 1 && !cursorFromTruncation
        ? number(currentItems.length) + (cursorNext ? '+' : '')
        : `第 ${number(currentPage)} 页`;
      $('gallery-count').hidden = false;
    } else {
      galleryMode = 'page';
      cursorFromTruncation = false;
      cursorHistory = [null];
      currentItems = res.items;
      currentPage = res.page ?? targetPage;
      totalPages = res.totalPages ?? 1;
      totalItems = res.total ?? res.items.length;
      galleryTruncated = Boolean(res.truncated);
      cursorNext = galleryTruncated ? (res.nextCursor || null) : null;
      if (!query) syncGalleryHash(group, currentPage, pushHistory);

      $('gallery-count').textContent = number(totalItems) + (galleryTruncated ? '+' : '');
      $('gallery-count').hidden = false;
    }

    if (!currentItems.length) {
      grid.classList.remove('list-view');
      let state;
      if (query && cursorNext) {
        state = empty('当前批次未找到匹配的文件', '仓库文件较多，可继续检索后续批次。');
        state.append(button(
          galleryMode === 'page' ? '继续检索后续文件' : '继续下一页搜索',
          () => galleryMode === 'page' ? continueWithCursor(cursorNext) : goToPage(currentPage + 1),
          'button',
        ));
      } else if (query) {
        state = empty('未找到匹配的文件', '换个关键词试试。');
      } else {
        state = empty(group ? '分组内暂无图片' : '图库还是空的', '选择图片、拖入文件或粘贴剪贴板中的图片。');
        state.append(button('选择图片', () => $('files').click(), 'button', 'plus'));
      }
      grid.replaceChildren(state);
      renderPagination();
      syncDetailModalNav();
      return true;
    }

    renderGalleryItems();
    renderPagination();
    syncDetailModalNav();
    return true;
  } catch (err) {
    if (version !== listVersion || err.name === 'AbortError' || (guard && !guard())) return false;
    if (preserveOnError) {
      notice(err.message, true);
      return false;
    }
    grid.classList.remove('list-view');
    grid.replaceChildren(empty('无法打开图库', err.message));
    $('pagination').hidden = true;
    syncDetailModalNav();
    return false;
  }
}

function imageMarkup(item) {
  const escape = text => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const href = escape(webURL(item.url).href);
  if (item.contentType.startsWith('video/')) {
    return `<video src="${href}" controls playsinline></video>`;
  }
  return `<img src="${href}" alt="${escape(fileName(item))}">`;
}
function mediaMarkdown(item) {
  return item.contentType.startsWith('video/') ? imageMarkup(item) : item.markdown;
}
function details(item) {
  const dimensions = el('dd', '', '—');
  const keyBtn = button(item.key, () => copy(item.key, 'Key 已复制'), 'mono-val');
  keyBtn.title = '点击复制 Key';

  // 分区 1：快捷复制（主行动区，主次分明）
  const copySection = el('section', 'detail-section',
    el('span', 'detail-label', '快捷复制'),
    el('div', 'detail-copy-row',
      button('复制直链', () => copy(item.url), 'button primary', 'link'),
      button(item.contentType.startsWith('video/') ? 'PR 视频' : 'Markdown', () => copy(mediaMarkdown(item)), 'button', 'md'),
      button('HTML', () => copy(imageMarkup(item)), 'button')));

  // 分区 2：分享与外链（临时签名分段按钮 + 短链，告别无样式原生下拉）
  let selectedTtl = '1h';
  const ttlSeg = el('div', 'seg');
  ttlSeg.setAttribute('role', 'group');
  ttlSeg.setAttribute('aria-label', '签名有效期');
  const ttlOptions = [['15m', '15分'], ['1h', '1时'], ['24h', '24时'], ['7d', '7天']];
  for (const [val, label] of ttlOptions) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(val === selectedTtl));
    b.addEventListener('click', () => {
      selectedTtl = val;
      for (const child of ttlSeg.children) child.setAttribute('aria-pressed', String(child === b));
    });
    ttlSeg.append(b);
  }

  const output = el('div');
  output.hidden = true;
  function showUrl(url, label) {
    output.replaceChildren(result(url, label));
    output.hidden = false;
  }

  const shareBox = el('div', 'detail-box',
    el('div', 'detail-box-row',
      ttlSeg,
      button('签名外链', async () => {
        const res = await api('/sign', 'POST', { key: item.key, ttl: selectedTtl });
        showUrl(res.url, '签名外链');
      }, 'button push', 'key')));

  if (linksAllowed()) {
    shareBox.append(
      el('hr', 'detail-box-sep'),
      el('div', 'detail-box-row',
        el('small', 'grow', '生成简洁 /s/ 代理短链'),
        button('生成短链', async () => {
          const { link } = await api('/links', 'POST', { target: item.key });
          showUrl(link.shortUrl, '短链');
          markStatsDirty();
        }, 'button', 'link')));
  }
  shareBox.append(output);

  const shareSection = el('section', 'detail-section',
    el('span', 'detail-label', '临时签名与短链'),
    shareBox);
  if (item.effectiveVisibility === 'private') {
    shareSection.append(el('small', '', item.visibility === 'private'
      ? '私有文件需携带上方签名外链访问，普通直链返回 403。'
      : '当前处于私有目录策略，需携带签名外链访问。'));
  }

  // 分区 3：紧凑文件属性
  const meta = el('dl', 'detail-meta');
  for (const [name, value] of [
    ['路径', el('dd', '', keyBtn)],
    ['分组', el('dd', '', item.group)],
    ['尺寸', dimensions],
    ['体积', el('dd', '', `${bytes(item.size)} · ${item.contentType}`)],
    ['上传', el('dd', '', `${date(item.uploaded)} · ${item.owner}`)],
  ]) meta.append(el('dt', '', name), value);

  // 分区 4：访问控制与管理
  const manageSection = el('section', 'detail-section detail-manage',
    el('span', 'detail-label', '权限与管理'));

  async function patch(data) {
    const { object } = await api(objectPath(item.key), 'PATCH', data);
    const idx = currentItems.findIndex(x => x.key === item.key);
    if (idx >= 0) currentItems[idx] = object;
    if (panel.isConnected && $('modal').open) details(object);
    const affectsStats = Boolean(data.moveToGroup || data.moveToKey);
    refreshObjects(false, affectsStats);
    notice('文件已更新');
  }
  if (isAdmin()) {
    const target = el('input', 'grow');
    target.setAttribute('list', 'suggestions');
    target.setAttribute('aria-label', '目标分组');
    target.value = item.group;
    manageSection.append(el('div', 'detail-move', target, button('移动分组', () => {
      const moveToGroup = target.value.trim();
      if (!moveToGroup || moveToGroup === item.group) throw new Error('请选择或输入其他分组。');
      confirmAction('移动分组', '原有链接将失效。若目标路径已有同名文件，会被覆盖。', '确认移动', () => patch({ moveToGroup }));
    })));
  }
  manageSection.append(el('div', 'row wrap',
    button(item.visibility === 'private' ? '设为公开' : '设为私有',
      () => patch({ visibility: item.visibility === 'private' ? 'public' : 'private' })),
    button(item.disabled ? '启用外链' : '禁用外链', () => patch({ disabled: !item.disabled })),
    button('删除', () => askDeleteObject(item, () => $('modal').close()), 'button danger push', 'trash')));

  const panel = el('div', 'detail-panel', copySection, shareSection, meta, manageSection);
  const stateBadges = flags(item);
  if (item.effectiveVisibility !== 'private') stateBadges.prepend(badge('公开', 'good'));

  detailVersion++;
  activeDetailKey = item.key;
  const navTools = buildDetailNavTools(item.key);

  const content = document.createDocumentFragment();
  content.append(preview(item, dimensions), panel);
  modal(fileName(item), content, 'detail', stateBadges, navTools);
}
function buildDetailNavTools(key) {
  const idx = currentItems.findIndex(x => x.key === key);
  if (idx < 0) return null;
  const canPrev = idx > 0 || currentPage > 1;
  const canNext = idx < currentItems.length - 1 || hasNextPage();
  if (!canPrev && !canNext) return null;

  const counterText = galleryMode === 'cursor'
    ? `第 ${number(currentPage)} 页 · ${idx + 1} / ${currentItems.length}`
    : `${number((currentPage - 1) * pageSize + idx + 1)} / ${number(totalItems)}${galleryTruncated ? '+' : ''}`;
  const prevBtn = button('上一张 (←)', () => stepDetail(-1), 'icon', 'left');
  const nextBtn = button('下一张 (→)', () => stepDetail(1), 'icon', 'right');
  prevBtn.disabled = !canPrev;
  nextBtn.disabled = !canNext;

  const frag = document.createDocumentFragment();
  frag.append(el('span', 'modal-counter', counterText), prevBtn, nextBtn);
  return frag;
}
function syncDetailModalNav() {
  if (!$('modal').open || !$('modal').classList.contains('detail') || !activeDetailKey) return;
  const toolsEl = $('modal-tools');
  const navTools = buildDetailNavTools(activeDetailKey);
  if (navTools) {
    toolsEl.replaceChildren(navTools);
    toolsEl.hidden = false;
  } else {
    toolsEl.replaceChildren();
    toolsEl.hidden = true;
  }
}
async function stepDetail(delta) {
  if (!activeDetailKey || steppingDetailVersion === detailVersion) return;
  const idx = currentItems.findIndex(x => x.key === activeDetailKey);
  if (idx < 0) return;
  const nextIdx = idx + delta;
  if (nextIdx >= 0 && nextIdx < currentItems.length) {
    details(currentItems[nextIdx]);
    return;
  }
  const targetPage = currentPage + (delta > 0 ? 1 : -1);
  if (delta < 0 && currentPage <= 1) return;
  if (delta > 0 && !hasNextPage()) return;
  const reqDetailVersion = detailVersion;
  steppingDetailVersion = reqDetailVersion;
  try {
    const ok = await goToPage(targetPage, {
      pushHistory: true,
      preserveOnError: true,
      guard: () => detailVersion === reqDetailVersion && $('modal').open && $('modal').classList.contains('detail'),
    });
    if (!ok || detailVersion !== reqDetailVersion || !$('modal').open || !$('modal').classList.contains('detail')) {
      return;
    }
    if (currentItems.length) {
      details(delta > 0 ? currentItems[0] : currentItems[currentItems.length - 1]);
    } else {
      $('modal').close();
      notice(cursorNext ? '当前批次无匹配结果，请点击页面中的「继续下一页搜索」' : '已到列表末尾');
    }
  } finally {
    if (steppingDetailVersion === reqDetailVersion) steppingDetailVersion = 0;
  }
}

// The file picker, page drop and clipboard share one upload queue.
const uploadDialog = $('upload-dialog');
const uploadForm = $('upload-form');
let queue = [], uploading = false;
uploadDialog.addEventListener('cancel', event => { if (uploading) event.preventDefault(); });
uploadDialog.addEventListener('close', () => {
  for (const entry of queue) URL.revokeObjectURL(entry.url);
  queue = [];
  $('queue').replaceChildren();
  $('copy-all-md').hidden = true;
});
function createQueueRow(entry) {
  const isVideo = entry.file.type.startsWith('video/') || /\.(mp4|m4v|webm|mov)$/i.test(entry.file.name);
  const thumb = el(isVideo ? 'video' : 'img');
  thumb.src = entry.url;
  if (isVideo) {
    thumb.muted = true;
    thumb.playsInline = true;
    thumb.preload = 'metadata';
  } else {
    thumb.alt = '';
  }
  const statusEl = el('small', '', bytes(entry.file.size));
  const actionsEl = el('div', 'row');
  const row = el('div', 'list-row', thumb,
    el('div', 'grow', el('strong', 'clip', entry.file.name), statusEl),
    actionsEl);
  entry.row = row;
  entry.statusEl = statusEl;
  entry.actionsEl = actionsEl;
  updateQueueRow(entry);
  return row;
}
function updateQueueRow(entry) {
  if (!entry.row) return;
  entry.statusEl.className = entry.error ? 'error' : '';
  entry.statusEl.textContent = entry.error || entry.status || bytes(entry.file.size);
  if (entry.done) {
    const btns = [
      button('复制直链', () => copy(entry.done.object.url), 'icon', 'link'),
      button('复制 Markdown', () => copy(mediaMarkdown(entry.done.object)), 'icon', 'md'),
    ];
    if (entry.done.shortUrl) btns.push(button('复制短链', () => copy(entry.done.shortUrl), 'button'));
    entry.actionsEl.replaceChildren(...btns);
  } else if (!uploading) {
    entry.actionsEl.replaceChildren(button('移除文件', () => {
      URL.revokeObjectURL(entry.url);
      const idx = queue.indexOf(entry);
      if (idx >= 0) queue.splice(idx, 1);
      entry.row.remove();
      if (!queue.length) uploadDialog.close();
      else updateQueueControls();
    }, 'icon', 'x'));
  } else {
    entry.actionsEl.replaceChildren();
  }
}
function updateQueueControls() {
  const doneCount = queue.filter(e => e.done).length;
  $('copy-all-md').hidden = doneCount < 2;
  $('start-upload').textContent = queue.length > 0 && doneCount === queue.length
    ? '完成'
    : uploading ? '上传中…' : '开始上传';
}
$('copy-all-md').addEventListener('click', () => {
  const lines = queue.filter(e => e.done).map(e => mediaMarkdown(e.done.object));
  if (lines.length) run(() => copy(lines.join('\n'), `已复制 ${lines.length} 条 Markdown`));
});
function addFiles(files) {
  const accepted = [...files].filter(f =>
    f.type.startsWith('image/') ||
    f.type.startsWith('video/') ||
    /\.(png|jpe?g|avif|webp|gif|apng|svg|bmp|heic|mp4|m4v|webm|mov)$/i.test(f.name)
  );
  if (!accepted.length) { notice('请选择图片、GIF 或 MP4/WebM 视频文件。', true); return; }
  if (!uploadDialog.open) {
    uploadForm.reset();
    const prefix = session.actor.allowedPrefix || '';
    uploadForm.elements.group.value = group || prefix.replace(/\/$/, '') || session.defaultGroup || 'default';
    $('prefix-note').textContent = prefix ? '文件将自动保存至你的专属目录 ' + prefix : '';
    $('upload-member-notice').hidden = isAdmin();
    $('shorten-field').hidden = !linksAllowed();
    uploadDialog.showModal();
  }
  const frag = document.createDocumentFragment();
  for (const file of accepted) {
    const entry = { file, url: URL.createObjectURL(file) };
    queue.push(entry);
    frag.append(createQueueRow(entry));
  }
  $('queue').append(frag);
  updateQueueControls();
}
for (const id of ['upload', 'add-files']) $(id).addEventListener('click', () => $('files').click());
$('files').addEventListener('change', event => {
  if (event.target.files.length) addFiles(event.target.files);
  event.target.value = '';
});
function acceptsFiles() {
  return Boolean(session) && !uploading && !$('modal').open && !$('confirmation').open;
}
document.addEventListener('paste', event => {
  if (!acceptsFiles() || !event.clipboardData?.files.length) return;
  event.preventDefault();
  addFiles(event.clipboardData.files);
});
document.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  $('drop').hidden = !acceptsFiles() || uploadDialog.open;
});
document.addEventListener('dragleave', event => { if (!event.relatedTarget) $('drop').hidden = true; });
document.addEventListener('drop', event => {
  event.preventDefault();
  $('drop').hidden = true;
  if (acceptsFiles()) addFiles(event.dataTransfer.files);
});
async function webp(file) {
  if (
    file.type.startsWith('video/') ||
    /^image\/(gif|apng|svg\+xml)$/i.test(file.type) ||
    /\.(gif|apng|svg|mp4|m4v|webm|mov)$/i.test(file.name)
  ) return file;
  const image = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  try { canvas.getContext('2d').drawImage(image, 0, 0); }
  finally { image.close(); }
  let blob;
  try {
    blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.85));
  } finally {
    canvas.width = canvas.height = 0;
  }
  if (blob?.type !== 'image/webp') throw new Error('转换失败，请取消 WebP 后重试。');
  return new File([blob], file.name.replace(/\.[^.]*$/, '') + '.webp', { type: blob.type });
}
submit(uploadForm, async form => {
  if (queue.every(e => e.done)) { uploadDialog.close(); return; }
  const fields = form.elements;
  const account = session;
  const target = fields.group.value.trim().replace(/\/+$/, '') || 'default';
  const prefix = account.actor.allowedPrefix;
  const visibilityVal = fields.visibility.value;
  const useWebp = fields.webp.checked;
  const useShorten = fields.shorten.checked && linksAllowed();
  const pending = queue.filter(e => !e.done);
  const concurrency = account.actor.role === 'admin' ? 2 : 1;

  let successful = 0;
  let lastDone = null;
  let abortedErr = null;
  uploading = true;
  form.querySelector('fieldset').disabled = form.querySelector('[data-close]').disabled = true;
  for (const entry of pending) updateQueueRow(entry);
  updateQueueControls();

  // WebP 转换串行锁避免浏览器并发解码大图的内存峰值；管理员网络上传并发上限 2，协作者保持串行保配额准确
  let webpChain = Promise.resolve();
  const convertWebpSerial = file => {
    const task = webpChain.then(() => {
      account.controller.signal.throwIfAborted();
      return webp(file);
    });
    webpChain = task.catch(() => {});
    return task;
  };

  try {
    let nextIndex = 0;
    const worker = async () => {
      while (!abortedErr) {
        const idx = nextIndex++;
        if (idx >= pending.length) break;
        const entry = pending[idx];
        entry.error = '';
        entry.status = useWebp ? '正在处理…' : '正在上传…';
        updateQueueRow(entry);
        try {
          let file = entry.file;
          if (useWebp) {
            file = await convertWebpSerial(entry.file);
            account.controller.signal.throwIfAborted();
            entry.status = '正在上传…';
            updateQueueRow(entry);
          }
          account.controller.signal.throwIfAborted();
          if (file.size > 95 * 1024 * 1024) throw new Error('单文件超过 95 MiB，大文件请使用 CLI 直传 R2 模式。');
          const params = new URLSearchParams();
          if (prefix && (target + '/').startsWith(prefix)) params.set('prefix', target + '/');
          else params.set('group', target);
          if (!prefix && target === 'default') params.set('flat', '1');
          params.set('visibility', visibilityVal);
          if (useShorten) params.set('shorten', '1');
          const extraHeaders = file.name ? { 'X-Filename': encodeURIComponent(file.name) } : null;
          entry.done = await api('/upload?' + params, 'POST', file, account, extraHeaders);
          entry.status = entry.done.object.key;
          if (fields.shorten.checked && !entry.done.shortUrl) entry.status += ' · 未生成短链';
          lastDone = entry.done;
          successful++;
        } catch (err) {
          if (err.name === 'AbortError') {
            abortedErr = err;
            break;
          }
          entry.error = err.message;
        }
        updateQueueRow(entry);
        updateQueueControls();
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
    if (abortedErr) throw abortedErr;

    if (successful) refreshObjects(true);
    const failed = queue.filter(e => !e.done).length;
    if (!failed && queue.length === 1 && lastDone) {
      let autoCopied = false;
      try {
        await navigator.clipboard.writeText(lastDone.shortUrl || lastDone.object.url);
        autoCopied = true;
      } catch {}
      notice(autoCopied ? '上传完成，链接已自动复制到剪贴板' : '上传完成，可点击复制链接');
    } else {
      notice(failed ? `${failed} 个文件失败，可重试未上传项。` : `已完成 ${successful} 个文件上传`, Boolean(failed));
    }
  } finally {
    uploading = false;
    form.querySelector('fieldset').disabled = form.querySelector('[data-close]').disabled = false;
    for (const entry of queue) {
      if (!entry.done) updateQueueRow(entry);
    }
    updateQueueControls();
  }
});

// Short links
function toggle(label, checked, onChange) {
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.setAttribute('role', 'switch');
  input.setAttribute('aria-label', label);
  input.title = label;
  input.addEventListener('change', () => run(async () => {
    try { await onChange(input.checked); }
    catch (err) { input.checked = !input.checked; throw err; }
  }, input));
  return input;
}
function matchesLinkQuery(link, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const hay = `${link.slug} ${link.target} ${link.note || ''} ${link.owner || ''}`.toLowerCase();
  return hay.includes(needle);
}
function renderLinksQuotaBar() {
  const q = $('search').value.trim();
  if (linksMaxCount !== null && linksMaxCount > 0 && !q && linksTotalCount !== null) {
    $('links-quota-text').textContent = `个人短链配额：${linksTotalCount} / ${linksMaxCount}`;
    $('links-quota-bar').hidden = false;
  } else {
    $('links-quota-bar').hidden = true;
  }
}
function renderEmptyLinksState() {
  const q = $('search').value.trim();
  $('link-list').replaceChildren(
    empty(q ? '未找到匹配的短链' : '还没有短链', q ? '换个关键词试试。' : '输入网址或图片 Key 即可创建。', 'link'),
  );
}
function prependLinkRow(link) {
  const host = $('link-list');
  let card = host.querySelector(':scope > .card');
  const existing = card ? [...card.children].find(node => node.dataset.slug === link.slug) : null;
  const existed = Boolean(existing) || currentLinks.some(x => x.slug === link.slug);
  currentLinks = [link, ...currentLinks.filter(x => x.slug !== link.slug)];
  if (!existed && linksTotalCount !== null) linksTotalCount++;
  renderLinksQuotaBar();
  if (!card) {
    card = el('div', 'card');
    host.replaceChildren(card);
  }
  const row = linkRow(link);
  if (existing) existing.replaceWith(row);
  else card.prepend(row);
}
function upsertLinkRow(updated) {
  const q = $('search').value.trim();
  const host = $('link-list');
  const card = host.querySelector(':scope > .card');
  const existing = card ? [...card.children].find(node => node.dataset.slug === updated.slug) : null;
  if (!matchesLinkQuery(updated, q)) {
    currentLinks = currentLinks.filter(x => x.slug !== updated.slug);
    if (existing) existing.remove();
    if (!card || !card.childElementCount) renderEmptyLinksState();
    return;
  }
  const idx = currentLinks.findIndex(x => x.slug === updated.slug);
  if (idx >= 0) currentLinks[idx] = updated;
  else currentLinks.unshift(updated);
  const row = linkRow(updated);
  if (existing) existing.replaceWith(row);
  else if (card) card.prepend(row);
}
function removeLinkRow(slug) {
  const host = $('link-list');
  const card = host.querySelector(':scope > .card');
  const existing = card ? [...card.children].find(node => node.dataset.slug === slug) : null;
  const existed = Boolean(existing) || currentLinks.some(x => x.slug === slug);
  currentLinks = currentLinks.filter(x => x.slug !== slug);
  if (existed && linksTotalCount !== null) linksTotalCount = Math.max(0, linksTotalCount - 1);
  renderLinksQuotaBar();
  if (existing) existing.remove();
  if (!card || !card.childElementCount) renderEmptyLinksState();
}
submit($('create-link'), async form => {
  const data = Object.fromEntries(new FormData(form));
  if (!data.ttl) delete data.ttl;
  const { link } = await api('/links', 'POST', data);
  form.reset();
  const hadSearch = Boolean($('search').value.trim());
  $('search').value = '';
  $('new-link').replaceChildren(result(link.shortUrl, '短链'));
  $('new-link').hidden = false;
  markStatsDirty();
  notice('短链已创建');
  if (view === 'links') {
    if (hadSearch || linksLoading || !linksLoaded) run(loadLinks);
    else prependLinkRow(link);
  }
});
function editLink(link) {
  const target = el('input');
  target.value = link.target;
  target.required = true;
  const note = el('input');
  note.value = link.note || '';
  note.maxLength = 240;
  const form = el('form', 'stack', el('label', '', '目标地址', target), el('label', '', '备注', note),
    el('button', 'button primary push', '保存修改'));
  submit(form, async () => {
    const { link: updated } = await api('/links/' + encodeURIComponent(link.slug), 'PATCH', { target: target.value.trim(), note: note.value.trim() });
    if (form.isConnected) $('modal').close();
    notice('短链已更新');
    if (view === 'links') {
      if (linksLoading || !linksLoaded) run(loadLinks);
      else upsertLinkRow(updated);
    }
  });
  modal('编辑短链 · ' + link.slug, form);
}
function linkRow(link) {
  const url = button(link.shortUrl, () => copy(link.shortUrl), 'clip link-title');
  url.title = '复制 ' + link.shortUrl;
  const target = el('a', 'target clip', link.targetUrl);
  try { target.href = webURL(link.targetUrl).href; }
  catch { target.removeAttribute('href'); }
  target.target = '_blank';
  target.rel = 'noopener noreferrer';
  target.title = link.targetUrl;
  const note = link.note ? ' · ' + link.note : '';
  const expires = link.expiresAt ? date(link.expiresAt) + ' 到期' : '永久';
  const info = el('div', 'grow', el('div', 'row', url,
    button('复制短链', () => copy(link.shortUrl), 'icon', 'copy')), target,
    el('small', '', `${link.owner} · ${expires}${note}`));
  const expired = Date.parse(link.expiresAt) <= Date.now();
  const status = link.disabled ? badge('已禁用', 'error') : expired ? badge('已过期', 'warning') : badge('正常', 'good');
  const path = '/links/' + encodeURIComponent(link.slug);
  const actions = el('div', 'row',
    toggle((link.disabled ? '启用' : '禁用') + '短链 ' + link.slug, !link.disabled, async enabled => {
      const { link: updated } = await api(path, 'PATCH', { disabled: !enabled });
      if (view === 'links') {
        if (linksLoading || !linksLoaded) run(loadLinks);
        else upsertLinkRow(updated);
      }
    }),
    button('编辑短链', () => editLink(link), 'icon', 'edit'),
    button('删除短链', () => confirmAction('删除短链', `删除“${link.shortUrl}”后，原地址会失效。`, '删除', async () => {
      await api(path, 'DELETE');
      $('new-link').hidden = true;
      markStatsDirty();
      if (view === 'links') {
        if (linksLoading || !linksLoaded) run(loadLinks);
        else removeLinkRow(link.slug);
      }
      notice('短链已删除');
    }), 'icon danger', 'trash'));
  const row = el('div', 'list-row', info, el('div', 'row', badge(link.targetType === 'image' ? '图片' : '网址'),
    badge(link.mode === 'proxy' ? '代理' : '跳转'), status), actions);
  row.dataset.slug = link.slug;
  return row;
}
async function loadLinks() {
  const version = ++listVersion;
  const req = ++linksRequestVersion;
  linksLoading = true;
  const host = $('link-list');
  const q = $('search').value.trim();
  host.replaceChildren(empty('正在加载…', '', 'link'));
  try {
    const res = await api('/links' + (q ? '?q=' + encodeURIComponent(q) : ''));
    if (version !== listVersion) return;
    currentLinks = res.items;
    linksLoaded = true;
    if (res.maxLinks !== undefined) linksMaxCount = res.maxLinks;
    if (!q) linksTotalCount = res.count;
    renderLinksQuotaBar();
    const items = res.items;
    host.replaceChildren(items.length ? el('div', 'card', ...items.map(linkRow)) :
      empty(q ? '未找到匹配的短链' : '还没有短链', q ? '换个关键词试试。' : '输入网址或图片 Key 即可创建。', 'link'));
  } catch (err) {
    if (version === listVersion && err.name !== 'AbortError') host.replaceChildren(empty('无法打开短链列表', err.message, 'link'));
  } finally {
    if (req === linksRequestVersion) linksLoading = false;
  }
}

// Administrator settings & unified collaborator management
function fillPolicy(policy) {
  const form = $('policy');
  for (const field of form.elements) {
    if (!field.name) continue;
    const value = policy[field.name];
    if (field.type === 'checkbox') field.checked = value;
    else field.value = Array.isArray(value) ? value.join('\n') : value;
  }
  form.querySelector('fieldset').disabled = false;
  session.defaultGroup = policy.defaultGroup;

  const collab = $('collab-policy');
  collab.elements.githubLoginEnabled.checked = Boolean(policy.githubLoginEnabled);
  collab.elements.memberQuotaMb.value = policy.memberQuotaMb ?? 1024;
  collab.elements.memberMaxLinks.value = policy.memberMaxLinks ?? 500;
}
submit($('policy'), async form => {
  const fields = form.elements;
  const lines = field => field.value.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
  const { policy } = await api('/policy', 'PUT', {
    publicAccess: fields.publicAccess.checked, allowEmptyReferer: fields.allowEmptyReferer.checked,
    allowedReferers: lines(fields.allowedReferers), privatePrefixes: lines(fields.privatePrefixes),
    cacheMaxAge: fields.cacheMaxAge.valueAsNumber, defaultGroup: fields.defaultGroup.value.trim(),
    publicBaseUrl: fields.publicBaseUrl.value.trim(),
  });
  fillPolicy(policy);
  run(() => loadStats(true));
  notice('外链策略已保存');
});
submit($('collab-policy'), async form => {
  const fields = form.elements;
  const { policy } = await api('/policy', 'PUT', {
    githubLoginEnabled: fields.githubLoginEnabled.checked,
    memberQuotaMb: fields.memberQuotaMb.valueAsNumber,
    memberMaxLinks: fields.memberMaxLinks.valueAsNumber,
  });
  fillPolicy(policy);
  run(loadUsers);
  notice('协作规则已保存');
});

function showSecretModal(title, subtitle, token) {
  const command = cliLoginCommand(session.url, token);
  modal(title, el('div', 'stack',
    el('p', 'muted', subtitle),
    el('div', 'secret', token),
    el('div', 'row wrap',
      button('复制密钥', () => copy(token, '密钥已复制'), 'button primary', 'copy'),
      button('复制 CLI 登录命令', () => copy(command, 'CLI 命令已复制'), 'button', 'terminal')),
    el('h3', '', '终端一键登录命令'),
    el('code', '', command)));
}

function mergeUserUsage(prev, next) {
  return {
    ...prev,
    ...next,
    objectCount: prev?.objectCount ?? next.objectCount ?? 0,
    totalBytes: prev?.totalBytes ?? next.totalBytes ?? 0,
    group: next.group || prev?.group || '',
    allowedPrefix: next.allowedPrefix || prev?.allowedPrefix || '',
    effectiveQuotaMb: next.effectiveQuotaMb ?? prev?.effectiveQuotaMb ?? 0,
  };
}
function renderEmptyUsersState() {
  $('users').replaceChildren(el('small', '', '还没有协作者。上方新建密钥用户，或开启 GitHub OAuth 后让协作者自助登录。'));
}
function prependUserRow(newUser) {
  currentUsers = [newUser, ...currentUsers.filter(u => u.id !== newUser.id)];
  const host = $('users');
  if (!host.querySelector('.list-row')) {
    host.replaceChildren(userRow(newUser));
    return;
  }
  const existing = [...host.children].find(node => node.dataset.userId === newUser.id);
  const row = userRow(newUser);
  if (existing) existing.replaceWith(row);
  else host.prepend(row);
}
function replaceUserRow(prevUser, updatedUser) {
  const merged = mergeUserUsage(prevUser, updatedUser);
  const idx = currentUsers.findIndex(u => u.id === merged.id);
  if (idx >= 0) currentUsers[idx] = merged;
  const host = $('users');
  const existing = [...host.children].find(node => node.dataset.userId === merged.id);
  if (existing) existing.replaceWith(userRow(merged));
}
function removeUserRow(userId) {
  currentUsers = currentUsers.filter(u => u.id !== userId);
  const host = $('users');
  const existing = [...host.children].find(node => node.dataset.userId === userId);
  if (existing) existing.remove();
  if (!host.querySelector('.list-row')) renderEmptyUsersState();
}
function userRow(user) {
  const path = '/users/' + encodeURIComponent(user.id);
  const av = el('span', 'user-avatar');
  setAvatar(av, user.displayName || user.username, user.avatarUrl);
  const quotaText = user.effectiveQuotaMb > 0 ? ` / ${user.effectiveQuotaMb} MB` : ' / 不限';
  const info = el('div', 'grow',
    el('div', 'row wrap',
      el('strong', '', user.displayName || user.username),
      badge(user.source === 'github' ? 'GitHub' : '密钥'),
      user.disabled ? badge('已禁用', 'error') : badge('正常', 'good')),
    el('small', 'user-meta', `${user.allowedPrefix} · ${number(user.objectCount)} 个文件 · ${bytesMiB(user.totalBytes)}${quotaText}`));

  const actions = el('div', 'row',
    button('查看TA的文件', () => chooseGroup(user.group), 'icon', 'gallery'),
    button('查看/复制密钥', async () => {
      const sec = await api(path + '/secret');
      showSecretModal(
        `协作者密钥 · ${sec.displayName}`,
        `专属目录：${sec.allowedPrefix}。如密钥不慎泄露，可点击重置立即作废旧令牌。`,
        sec.token,
      );
    }, 'icon', 'key'),
    button('重置密钥', () => confirmAction(
      '重置协作者密钥',
      `重置后，“${user.displayName}”原有的网页与终端登录都将立即失效，需使用新密钥重新登录。`,
      '确认重置',
        async () => {
          const rotated = await api(path + '/rotate', 'POST');
          showSecretModal(
            `已重置密钥 · ${rotated.user.displayName}`,
            '旧密钥已作废，请将新密钥或一键命令发给对方。',
            rotated.token,
          );
          if (usersLoading || !usersLoaded) run(loadUsers);
          else replaceUserRow(user, rotated.user);
          markStatsDirty();
        },
      ), 'icon', 'refresh'),
      toggle((user.disabled ? '启用' : '禁用') + '协作者 ' + user.displayName, !user.disabled, async enabled => {
        const { user: updated } = await api(path, 'PATCH', { disabled: !enabled });
        if (usersLoading || !usersLoaded) run(loadUsers);
        else replaceUserRow(user, updated);
        markStatsDirty();
      }),
      button('删除协作者', () => {
        const purgeBox = el('input');
        purgeBox.type = 'checkbox';
        const extra = user.objectCount > 0
          ? el('label', 'check', purgeBox, `同时永久删除 ${user.allowedPrefix} 下的 ${user.objectCount} 个文件`)
          : null;
        confirmAction(
          '删除协作者',
          `删除后，“${user.displayName}”将无法再登录或上传。`,
          '确认删除',
          async () => {
            const q = purgeBox.checked ? '?purgeFiles=1' : '';
            const del = await api(path + q, 'DELETE');
            if (del.hasMoreFiles || usersLoading || !usersLoaded) {
              run(loadUsers);
            } else {
              removeUserRow(user.id);
            }
            if (del.purgedFiles > 0) run(() => loadStats(true));
            else markStatsDirty();
            if (del.hasMoreFiles) {
              notice(`已停用并清理首批 ${del.purgedFiles} 个文件，目录仍有剩余，请再次点击删除以继续清空`, true);
            } else {
              notice(del.purgedFiles ? `已删除协作者并清理 ${del.purgedFiles} 个文件` : '已删除协作者');
            }
          },
          extra,
        );
      }, 'icon danger', 'trash'));

  const row = el('div', 'list-row', av, info, actions);
  row.dataset.userId = user.id;
  return row;
}

submit($('create-user'), async form => {
  const data = new FormData(form);
  const displayName = String(data.get('displayName') || '').trim();
  const username = String(data.get('username') || '').trim();
  const rawQuota = String(data.get('quotaMb') || '').trim();
  const payload = { displayName };
  if (username) payload.username = username;
  if (rawQuota !== '') payload.quotaMb = Number(rawQuota);
  const { token, user } = await api('/users', 'POST', payload);
  form.reset();
  showSecretModal(
    `协作者已创建 · ${user.displayName}`,
    `专属目录为 ${user.allowedPrefix}。密钥已加密保存，后续随时可在协作者列表中查看或重置。`,
    token,
  );
  if (usersLoading || !usersLoaded) run(loadUsers);
  else prependUserRow(user);
  markStatsDirty();
});

async function loadUsers() {
  const version = ++usersVersion;
  usersLoading = true;
  try {
    const res = await api('/users');
    if (version !== usersVersion) return;
    const statusBadge = $('github-oauth-status');
    if (res.configured) {
      statusBadge.textContent = res.githubLoginEnabled ? 'GitHub 登录已开启' : 'GitHub 登录已暂停';
      statusBadge.className = 'badge push ' + (res.githubLoginEnabled ? 'good' : 'warning');
    } else {
      statusBadge.textContent = 'GitHub 登录未配置';
      statusBadge.className = 'badge push';
    }

    currentUsers = res.users;
    usersLoaded = true;
    const host = $('users');
    if (!res.users.length) {
      renderEmptyUsersState();
      return;
    }
    host.replaceChildren(...res.users.map(userRow));
  } finally {
    if (version === usersVersion) usersLoading = false;
  }
}

async function loadSettings() {
  const version = ++settingsVersion;
  $('policy').querySelector('fieldset').disabled = true;
  renderAccounts($('local-accounts'));
  await Promise.all([
    api('/policy').then(({ policy }) => { if (version === settingsVersion) fillPolicy(policy); }),
    loadUsers(),
  ]);
}

function consumeHashDirectives() {
  const raw = location.hash || '';
  if (!raw || raw.startsWith('#/')) return {};
  const body = raw.slice(1);
  const params = new URLSearchParams(body);
  const oauthRaw = params.get('oauth');
  const oauthErrRaw = params.get('oauth_error');
  const cliCode = params.get('cli_code');
  if (oauthRaw || oauthErrRaw || cliCode) {
    history.replaceState(null, '', '#/gallery');
  }
  return {
    oauth: oauthRaw ? decodeBase64UrlJson(oauthRaw) : null,
    oauthError: oauthErrRaw ? decodeBase64UrlJson(oauthErrRaw) : null,
    cliCode: cliCode || '',
  };
}

async function start() {
  try {
    const saved = JSON.parse(localStorage.getItem(accountKey) || '[]');
    accounts = saved.filter(a => {
      try { return a.id && a.name && a.token && endpoint(a.url) === a.url; }
      catch { return false; }
    });
  } catch { accounts = []; }

  const dir = consumeHashDirectives();
  if (dir.cliCode) pendingCliCode = dir.cliCode;

  if (dir.oauth?.token) {
    try {
      await connect({
        url: dir.oauth.url || location.origin,
        name: dir.oauth.name || dir.oauth.username || '',
        token: dir.oauth.token,
      });
      notice(pendingCliCode ? 'GitHub 登录成功，请在弹窗中确认授权终端' : 'GitHub 登录成功');
      return;
    } catch (err) {
      showLogin();
      if (err.name !== 'AbortError') $('login-error').textContent = err.message;
      return;
    }
  }

  if (accounts.length) {
    try {
      await connect(accounts[0]);
      if (dir.oauthError?.message) notice(dir.oauthError.message, true);
      return;
    } catch (err) {
      showLogin();
      if (err.name !== 'AbortError') $('login-error').textContent = err.message;
      return;
    }
  }

  showLogin();
  if (dir.oauthError?.message) $('login-error').textContent = dir.oauthError.message;
}
start();
