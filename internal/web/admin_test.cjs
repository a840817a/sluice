// Run with: node --test internal/web/admin_test.cjs
const { afterEach, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
// The names the Go side defines and this page must handle: modes, actions,
// Export states, reason and failure codes, error codes and JSON fields. The Go
// test TestAdminNames derives the file from the code; refresh it with the
// command that test prints.
const names = JSON.parse(fs.readFileSync(`${__dirname}/../httpapi/testdata/admin-names.json`, 'utf8'));
// ── Data that stands for what the Go side sends or receives ─────────────────
//
// named(type, value) holds test data to the JSON field names the names file
// lists under `types`. A type word is a struct's name, `[]T` or `map[string]T`.
//
//  - Every key of a struct value, at any depth, must be a field of its type:
//    a fixture cannot invent a name.
//  - Reading a key that is not a field of the type throws: code under test
//    cannot read a name Go does not send. A struct, list or map that a field
//    holds comes back wrapped the same way, so the check follows nesting.
//
// Only names are checked, not the types or values of fields. A failure is also
// recorded in `violations`, and the afterEach below fails the test for it:
// the UI catches errors in places (a submit, a preflight), and one of them
// would otherwise vanish into an error message the test does not look at.
const violations = [];
// What the UI itself adds to a type's data, which Go does not send: type →
// { name: why }. Every entry must be read or present in test data at least
// once, and must not be a field Go has (the last test of this file).
const UI_ONLY = {
  errorBody: {
    status: 'api.js puts the HTTP status on the Error it throws for an error body (ApiError.status); startFailure and pollReason read it',
  },
};
const uiOnlyUsed = new Set();
const namedProxies = new WeakMap(); // proxy → the type word it checks
const fail = message => { violations.push(message); throw new Error(message); };
// Keys any object answers (constructor, toString...) and the ones the runtime
// asks of anything it awaits or serialises.
const passesCheck = key => typeof key === 'symbol' || key in Object.prototype || key === 'then' || key === 'toJSON';
const structFields = type => {
  const fields = names.types[type];
  if (!fields) throw new Error(`the names file has no type ${type}`);
  return fields;
};
const isStruct = type => !(type === 'string' || type === 'number' || type === 'bool' || type.startsWith('[]') || type.startsWith('map[string]'));
// An allowed UI-only name of a struct type, noted as used.
const uiOnly = (type, key) => {
  if (!UI_ONLY[type] || !(key in UI_ONLY[type])) return false;
  uiOnlyUsed.add(`${type}.${key}`);
  return true;
};

// Checks every key of value, to any depth, against type.
function validate(type, value) {
  if (value === null || typeof value !== 'object') return;
  if (type.startsWith('[]')) {
    if (!Array.isArray(value)) fail(`${type} is not a list`);
    value.forEach(item => validate(type.slice(2), item));
  } else if (type.startsWith('map[string]')) {
    Object.keys(value).forEach(key => validate(type.slice(11), value[key]));
  } else if (isStruct(type)) {
    const fields = structFields(type);
    for (const key of Object.keys(value)) {
      if (key in fields) validate(fields[key], value[key]);
      else if (!uiOnly(type, key)) fail(`${type} has no field ${key}`);
    }
  }
}

function named(type, value) {
  if (value === null || typeof value !== 'object') return value;
  if (namedProxies.get(value) === type) return value;
  validate(type, value);
  let proxy;
  if (type.startsWith('[]')) {
    const elem = type.slice(2);
    proxy = new Proxy(value, {
      get: (target, key) => (typeof key === 'string' && /^\d+$/.test(key) ? named(elem, target[key]) : Reflect.get(target, key)),
    });
  } else if (type.startsWith('map[string]')) {
    const elem = type.slice(11);
    proxy = new Proxy(value, {
      get: (target, key) => (typeof key === 'string' && !passesCheck(key) ? named(elem, target[key]) : Reflect.get(target, key)),
    });
  } else if (isStruct(type)) {
    const fields = structFields(type);
    proxy = new Proxy(value, {
      get(target, key) {
        if (passesCheck(key)) return Reflect.get(target, key);
        if (key in fields) return named(fields[key], target[key]);
        if (uiOnly(type, key)) return target[key];
        return fail(`${type} has no field ${key}`);
      },
    });
  } else {
    return value;
  }
  namedProxies.set(proxy, type);
  return proxy;
}

// A function that holds its arguments (a type word each, or null for one that
// is not Go data) and its answer to named().
const checked = (fn, argTypes, ret) => (...args) => {
  const answer = fn(...args.map((a, i) => (argTypes[i] ? named(argTypes[i], a) : a)));
  return ret ? named(ret, answer) : answer;
};
// A copy of a module namespace in which the listed functions are checked.
// spec: name → [argument types, answer type], or name → fn => replacement.
function checkedNamespace(ns, spec) {
  const out = { ...ns };
  for (const [name, how] of Object.entries(spec)) {
    if (typeof ns[name] !== 'function') throw new Error(`${name} is not a function of the module`);
    out[name] = typeof how === 'function' ? how(ns[name]) : checked(ns[name], how[0], how[1]);
  }
  return out;
}

// The names an api.js call rejects with: the error body's code, field and
// item, and the status api.js adds. The fake api's rejections stand for them.
const checkError = err => {
  const props = {};
  for (const key of Object.keys(err)) props[key] = err[key];
  named('errorBody', props);
};
// The promise a fake api call gives the code under test: the answer or the
// rejection of promise, checked as the call's answer type.
function answerOf(promise, type) {
  return promise.then(value => named(type, value), err => { checkError(err); throw err; });
}
// A body the UI sent, checked against the call's request type. The call is
// made inside the UI's own try/catch, so a failure is left to afterEach.
function bodyOf(type, body) {
  try { named(type, body); } catch { /* recorded in violations */ }
}
// The request and answer types the names file gives an admin API call.
const endpoint = (method, path) => {
  const row = names.endpoints.find(e => e.method === method && e.path === path);
  if (!row) throw new Error(`the names file has no endpoint ${method} ${path}`);
  return row;
};
const PREFLIGHT = endpoint('POST', '/admin/api/channels/{channelID}/exports/preflight');
const START = endpoint('POST', '/admin/api/channels/{channelID}/exports');
const CANCEL = endpoint('POST', '/admin/api/exports/{exportID}/cancel');
const CREATE = endpoint('POST', '/admin/api/channels');
const UPDATE = endpoint('PUT', '/admin/api/channels/{channelID}');
const KEYS = endpoint('POST', '/admin/api/channels/{channelID}/keys');

afterEach(() => {
  const found = violations.splice(0);
  assert.deepEqual(found, [], 'test data or code under test used a name the Go side does not have');
});

// The modules tests import natively, loaded once before any test runs, with
// the entry points that take Go data checked (checkedNamespace). The real
// modules hand each other what they were given, so the data stays checked as
// it travels down.
// What items.js imports: the real view modules (set below, once loaded), and a
// fake api for the file URL.
// index.html as the browser shows it once main.js has written the words in: the
// markup carries keys (data-t="key" for an element's text, data-t-<attribute>="key"
// for an attribute), and the page script fills them from the catalogue. Tests
// that read the markup for what it says read it through this, so what they
// assert is the page's words; the tests of the keys themselves read the file.
function pageHTML(raw = fs.readFileSync(`${__dirname}/static/admin/index.html`, 'utf8')) {
  const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  return raw.replace(/<([a-z][\w-]*)((?:\s[^<>]*?)?)(\/?)>/gi, (tag, name, attrs, close) => {
    if (!/\bdata-t(?:-[\w-]+)?="/.test(attrs)) return tag;
    let text = null;
    const rest = attrs.replace(/\sdata-t(-[\w-]+)?="([^"]+)"/g, (_, attr, key) => {
      if (!Object.hasOwn(zhWords, key)) throw new Error(`index.html names ${key}, which the catalogue lacks`);
      if (!attr) { text = zhWords[key]; return ''; }
      return ` ${attr.slice(1)}="${escape(zhWords[key])}"`;
    });
    return `<${name}${rest}${close}>${text === null ? '' : escape(text)}`;
  });
}
const itemsImports = { './api.js': { exportFileURL: id => `/admin/api/exports/${id}/file` } };
// items.js waits for an animation to end before it takes a transient class off
// or a leaving row out. These timers fire at once, so a test that is not about
// motion sees the DOM as it was before there was any; the tests of the motion
// give their own (`manualTimers`).
const syncTimers = { setTimeout: fn => { fn(); return 0; }, clearTimeout() {} };
let fmt, itemViewModule, itemView, channelForm, channelActions, dashboard, exportDrawer, i18nNs, langNs, zhWords;
before(async () => {
  i18nNs = await import('./static/admin/js/i18n.mjs');
  langNs = await import('./static/shared/lang.mjs');
  zhWords = (await import('./static/admin/js/i18n/zh-Hant.mjs')).default;
  fmt = checkedNamespace(await import('./static/admin/js/format.mjs'), {
    trackSpec: [['TrackStats']], reasonText: [['Reason']], exportErrorText: [['Failure']],
    exportActive: [['Job']], exportPercent: [['Job']], exportLine: [['Job']], holeRanges: [['Hole']],
    repOptionLabel: [['RepOption']], includedText: [['IncludedTrack', '[]RepOption']],
  });
  itemViewModule = checkedNamespace(await import('./static/admin/js/item-view.mjs'), {
    itemView: [[null, 'PublicConfig', 'ChannelStatus', '[]Job']], trackRowView: [['TrackStats']],
    isDegraded: [['ChannelStatus']], groupChannels: [['map[string]ChannelInfo']],
    summarize: [['map[string]ChannelInfo']], sourceLabel: [['SourceStatus']],
  });
  ({ itemView } = itemViewModule);
  channelForm = checkedNamespace(await import('./static/admin/js/channel-form.mjs'), {
    // What an add or an edit sends: a Config (an add may also send an id,
    // which the form does not).
    channelBody: [[null, 'PublicConfig'], 'Config'], loadedValues: [['PublicConfig']], restartFields: [[null, 'PublicConfig']],
  });
  channelActions = checkedNamespace(await import('./static/admin/js/channel-actions.mjs'), {
    actionLabel: [[null, 'ChannelStatus']], actionSpec: [[null, null, 'ChannelInfo']],
    channelActions: create => opts => create({ ...opts, channel: id => named('ChannelInfo', opts.channel(id)) }),
  });
  dashboard = checkedNamespace(await import('./static/admin/js/dashboard.mjs'), { diskView: [['diskResponse']] });
  exportDrawer = checkedNamespace(await import('./static/admin/js/export-drawer.mjs'), {
    groupExports: [['[]Job', 'map[string]ChannelInfo']], sizeView: [['Preflight']],
    allowHolesRowVisible: [['Preflight']], exportRowView: [['Job']],
    // What the drawer asks the server and is told, and what it draws from.
    createExportDrawer: create => opts => create({
      ...opts,
      readSelection: () => named('Selection', opts.readSelection()),
      api: {
        preflight: (id, selection) => { bodyOf(PREFLIGHT.request, selection); return answerOf(opts.api.preflight(id, selection), PREFLIGHT.response); },
        start: (id, selection) => { bodyOf(START.request, selection); return answerOf(opts.api.start(id, selection), START.response); },
      },
    }),
    exportActions: actions => opts => {
      const made = actions({ ...opts, api: { ...opts.api, cancel: id => answerOf(opts.api.cancel(id), CANCEL.response) } });
      return {
        ...made,
        cancel: (id, job) => made.cancel(id, job && named('Job', job)),
        remove: (id, job) => made.remove(id, named('Job', job)),
      };
    },
  });
  Object.assign(itemsImports, {
    './item-view.mjs': itemViewModule, './export-drawer.mjs': exportDrawer, './format.mjs': fmt,
  });
});
// What main.js reads from the browser to choose its language: the tests run in
// zh-Hant, the language of a browser that says Chinese. A test of the choice
// gives its own.
const pageGlobals = ({ search = '', storage, languages = ['zh-TW'] } = {}) => ({ location: { search }, navigator: { languages }, localStorage: storage });
// What itemView writes to each ref of channel c, titled T.
const view = status => itemView('c', { title: 'T' }, status).refs;
// What the page scripts' tests share: the harness, fakeEl, deferred and plain.
const { domHarness: harness, fakeEl, deferred, plain } = require('./domharness.cjs');
// The page scripts' entry points that take Go data, checked as the view modules
// are (checkedNamespace): what each is given, as its types. The scripts call
// each other through these names too, which only repeats the check.
const DOM_ENTRIES = {
  'items.js': {
    renderItems: [[null, 'map[string]ChannelInfo', '[]Job']], renderExportRows: [[null, '[]Job']], renderTracks: [[null, '[]TrackStats']],
  },
  'exports.js': { renderExports: [['[]Job', 'map[string]ChannelInfo']] },
};
function domHarness(file, opts = {}) {
  // Every page script imports the catalogue's lookup; the tests run it in the default language.
  const ctx = harness(`admin/js/${file}`, { ...opts, imports: { './i18n.mjs': i18nNs, ...opts.imports } });
  for (const [name, how] of Object.entries(DOM_ENTRIES[file] || {})) {
    if (typeof ctx[name] !== 'function') throw new Error(`${file} has no function ${name}`);
    ctx[name] = checked(ctx[name], how[0], how[1]);
  }
  return ctx;
}

// The specifiers of mainDefaults whose entries the test of the stand-ins does
// not search for names main.js does not read.
const MAIN_REAL = ['./i18n.mjs', '../../shared/lang.mjs', './channel-actions.mjs', './item-view.mjs', './dashboard.mjs'];
// What loadMain gives main.js for each of its imports. A stand-in that throws
// names itself.
function mainDefaults() {
  const noop = () => {};
  const missing = name => () => { throw new Error(`${name} has no stand-in in this test`); };
  return {
    './i18n.mjs': i18nNs, '../../shared/lang.mjs': langNs, './channel-actions.mjs': channelActions, './item-view.mjs': itemViewModule,
    './dashboard.mjs': { ...dashboard, createPoller: () => ({ start: noop, now: noop }) },
    './api.js': { listChannels: missing('api.listChannels'), listExports: missing('api.listExports'), getDisk: missing('api.getDisk') },
    './items.js': { channelFor: noop, fillError: noop, filterBy: noop, initColumns: noop, renderItems: noop, setBusy: noop },
    './forms.js': {
      configure: noop, initForms: noop, setHistoryDefault: noop,
      openEdit: missing('forms.openEdit'), deleteChannel: missing('forms.deleteChannel'),
    },
    './exports.js': {
      configure: noop, initExports: noop, renderExports: noop,
      openExport: missing('exportsUI.openExport'), cancelExport: missing('exportsUI.cancelExport'), deleteExport: missing('exportsUI.deleteExport'),
    },
    './menu.js': { initMenus: noop },
    './lang-switch.js': { initLanguageSwitch: noop },
    './dialog.js': { confirmAction: noop, initDialog: noop },
    './disk.js': { renderDisk: noop },
    './toast.js': { announce: noop, clearMsg: noop, clearMsgIf: noop, showMsg: noop },
  };
}
// whole(ns) marks a replacement that loadMain passes to main.js as it is.
const WHOLE = new WeakSet();
const whole = ns => (WHOLE.add(ns), ns);
// Runs main.js on document and globals. replaced is keyed by import specifier;
// its names are merged over that specifier's stand-in. A replacement marked with
// whole() is passed as it is.
function loadMain(document, globals, replaced = {}) {
  const imports = mainDefaults();
  for (const [from, names] of Object.entries(replaced)) {
    if (!Object.hasOwn(imports, from)) throw new Error(`main.js has no stand-in for ${from}`);
    imports[from] = WHOLE.has(names) ? names : { ...imports[from], ...names };
  }
  harness('admin/js/main.js', { document, ...globals, imports });
}

// The page the overlays share: .shell, the toast, and the five .drawer-overlay
// elements, with the document-level listeners overlay.js registers. The real
// overlay.js runs on it; each user (forms.js, dialog.js, exports.js) is
// loaded on a document that inherits from it, so they all see one focus, one
// stack and one set of listeners. An element that is inert, or sits inside
// one, takes no focus (as in a browser).
function overlayPage() {
  const log = [], listeners = {};
  let active = null;
  const base = {
    get activeElement() { return active; },
    set activeElement(el) { active = el; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  };
  const shell = Object.assign(fakeEl(), { id: 'shell', inert: false });
  const msg = Object.assign(fakeEl(), { id: 'msg', inert: false });
  const overlays = {};
  const match = {
    '.shell': () => [shell], '.drawer-overlay': () => Object.values(overlays), '#msg': () => [msg],
  };
  base.querySelector = sel => (match[sel] ? match[sel]()[0] || null : null);
  base.querySelectorAll = sel => sel.split(',').map(s => s.trim()).flatMap(s => (match[s] ? match[s]() : []));
  const document = Object.create(base);
  // Makes el take focus as a browser does: not while it is inert or inside an
  // inert container. A name for the log.
  const focusable = (el, name, within) => Object.assign(el, {
    name, within, isConnected: true,
    focus() {
      if (within && within.inert) { log.push(`${name}: blocked`); return; }
      active = el; log.push(name);
    },
  });
  // A control on the page behind the overlays, such as an item's button.
  const onPage = name => focusable(Object.assign(fakeEl('button'), { closest: () => null }), name, shell);
  const overlay = (id, { safe = false, field = false } = {}) => {
    const el = Object.assign(fakeEl(), { id, inert: false, closest: () => null });
    el.safe = safe ? focusable(fakeEl('button'), `${id}.safe`, el) : null;
    el.field = field ? focusable(fakeEl('input'), `${id}.field`, el) : null;
    el.querySelector = sel => (sel === '[data-autofocus]' ? el.safe : sel.startsWith('input') ? el.field : null);
    // What the click on the item inside the overlay targets.
    el.drawer = Object.assign(fakeEl(), { closest: () => null });
    overlays[id] = el;
    return el;
  };
  [['addOverlay', { field: true }], ['editOverlay', { field: true }], ['deleteOverlay', { safe: true }],
    ['confirmOverlay', { safe: true }], ['exportOverlay', {}]].forEach(([id, o]) => overlay(id, o));
  // Loading the file adds its document listeners.
  const overlayNs = domHarness('overlay.js', { document });
  const dispatch = (type, event) => (listeners[type] || []).forEach(fn => fn(event));
  return {
    document, shell, msg, overlays, overlay, onPage, focusable, log, listeners, overlayNs,
    // The keys and clicks, as the document's listeners see them.
    press: key => dispatch('keydown', { key }),
    click: target => dispatch('click', { target }),
    // The elements that are open, by id, in the order of the page.
    openIds: () => Object.values(overlays).filter(o => o.classList.contains('open')).map(o => o.id),
    inertIds: () => [shell, ...Object.values(overlays)].filter(o => o.inert).map(o => o.id),
    // What is inert while `id` is the top overlay: the page and every other overlay, open or not.
    inertExcept: id => ['shell', ...Object.keys(overlays).filter(k => k !== id)],
  };
}

// forms.js, initialised, on a fake document that holds just the elements it
// looks up by id; channel-form.mjs and format.mjs are the real modules.
// channel is the last poll's answer about the one channel there is, less its config.
function formsDom({ FormData, config = {}, channel = {}, confirm = async () => true, deleteChannel, page = overlayPage() } = {}) {
  const nodes = new Map(), calls = [], messages = [];
  const add = (id, props = {}) => {
    const el = Object.assign(fakeEl(), { id, querySelector: () => null }, props);
    nodes.set(id, el);
    return el;
  };
  const fields = ['title', 'source_type', 'key_mode', 'source_url', 'enable_playready', 'playready_license_url',
    'enable_widevine', 'widevine_license_url', 'forward_client_ip', 'history', 'history_max_age', 'history_max_bytes'];
  const form = (id, extra = []) => {
    const f = add(id, { button: { disabled: false }, resets: 0, querySelectorAll: () => [], removeAttribute() {} });
    f.elements = Object.fromEntries([...fields, ...extra].map(name => [name, { value: '', checked: false, disabled: false }]));
    f.querySelector = sel => (sel.includes('submit') ? f.button : sel === '[data-fields]' ? { prepend() {} } : null);
    f.reset = () => { f.resets++; };
    return f;
  };
  form('addForm', ['content_keys']);
  form('editForm'); // an edit has no key input
  form('deleteForm');
  ['addOverlay', 'editOverlay', 'deleteOverlay'].forEach(id => nodes.set(id, page.overlays[id]));
  ['openAdd', 'editTitle', 'editRestartNote', 'deleteTitle', 'deleteHint', 'deleteBody',
    'deletePurge', 'deletePurgeWarning', 'deleteSubmit', 'addKeysField'].forEach(id => add(id));
  // The dialog's safe button is the one that takes focus when it opens.
  nodes.set('deleteCancel', Object.assign(page.overlays.deleteOverlay.safe, { textContent: '取消' }));
  for (const prefix of ['add', 'edit']) {
    ['SourceType', 'KeyMode', 'SourceURL', 'DrmSection', 'KeyModeDesc', 'FetchHeaders', 'LicenseHeaders', 'LicenseHeadersSection']
      .forEach(name => add(`${prefix}${name}`));
    ['PlayReadyHint', 'WidevineHint'].forEach(name => add(`${prefix}${name}`, { hidden: true }));
    // The history select with the three explicit options the template has
    // (the fallback option is the page's to add), and the block of limit
    // inputs that only history limited shows.
    const select = add(`${prefix}History`, { prepend(o) { o.parent = select; select.children.unshift(o); } });
    for (const [value, textContent] of [['all', '全部保留'], ['limited', '有上限'], ['window', '只保留直播視窗']]) {
      select.appendChild(Object.assign(fakeEl('option'), { value, textContent }));
    }
    Object.defineProperty(select, 'options', { get: () => select.children });
    const limits = [nodes.get(`${prefix}Form`).elements.history_max_age, nodes.get(`${prefix}Form`).elements.history_max_bytes];
    add(`${prefix}HistoryLimits`, { hidden: true, querySelectorAll: () => limits });
  }
  // The fields template as a fragment holds, for the two selectors that stamp
  // ids: its data-role elements and the labels that point at one.
  const html = pageHTML();
  const fieldsTpl = templateHTML(html, 'channelFieldsTpl');
  const stamped = {
    '[data-role]': () => [...fieldsTpl.matchAll(/data-role="([\w-]+)"/g)].map(m => Object.assign(fakeEl(), { dataset: { role: m[1] } })),
    'label[data-for]': () => [...fieldsTpl.matchAll(/<label data-for="([\w-]+)"/g)].map(m => Object.assign(fakeEl('label'), { dataset: { for: m[1] } })),
  };
  const mounts = [];
  const fragment = () => {
    const els = Object.fromEntries(Object.entries(stamped).map(([sel, make]) => [sel, make()]));
    mounts.push(els);
    return { querySelectorAll: sel => els[sel] || [], querySelector: () => ({ hidden: true, remove() {} }) };
  };
  add('channelFieldsTpl', { content: { cloneNode: fragment } });
  // A header row, as loadHeaders stamps it. The fake lists no rows back, so a
  // header the body carries came from the stored config, not from the form.
  const row = () => {
    const r = fakeEl(), parts = { '.hdr-name': fakeEl('input'), '.hdr-value': fakeEl('input'), '.btn-remove': fakeEl('button') };
    r.querySelector = sel => parts[sel] || null;
    return r;
  };
  add('headerRowTpl', { content: { cloneNode: () => ({ querySelector: () => row() }) } });
  const document = Object.assign(Object.create(page.document), { getElementById: id => nodes.get(id) || null, createElement: fakeEl });
  const items = domHarness('items.js', { document, imports: itemsImports, ...syncTimers });
  // The api's answer is given by the type the names file gives the call, and
  // the body the UI sends is held to the call's request type.
  const request = (call, bodyAt) => (...args) => {
    const d = deferred();
    calls.push({ ...d, args });
    // addKeys is given the keys; api.js builds its body, which no test sees.
    if (bodyAt !== undefined) bodyOf(call.request, args[bodyAt]);
    return answerOf(d.promise, call.response);
  };
  const ctx = domHarness('forms.js', {
    document,
    FormData: FormData || class { entries() { return [['title', 'draft']]; } },
    imports: {
      './api.js': { createChannel: request(CREATE, 0), updateChannel: request(UPDATE, 1), addKeys: request(KEYS), deleteChannel },
      './items.js': { channelFor: () => named('ChannelInfo', { status: {}, ...channel, config }), fillError: items.fillError },
      './channel-form.mjs': channelForm,
      './dialog.js': { confirmAction: confirm },
      './format.mjs': fmt,
      './overlay.js': page.overlayNs,
    },
  });
  ctx.configure({ message: (...args) => messages.push(args), changed() {} });
  ctx.initForms();
  return { ctx, page, mounts, node: id => nodes.get(id), calls, messages, submit: id => nodes.get(id).listeners.submit({ preventDefault() {} }) };
}

test('busy while in flight', async () => {
  const session = new channelForm.FormSession();
  session.open();
  const d = deferred();
  const first = session.submit(() => d.promise);
  assert.equal(session.busy, true);
  let ran = false;
  assert.deepEqual(await session.submit(() => { ran = true; }), { status: 'busy' });
  assert.equal(ran, false, 'a submit while one is in flight runs nothing');
  d.resolve('saved');
  assert.deepEqual(await first, { status: 'ok', value: 'saved', current: true });
  assert.equal(session.busy, false);
  const failure = new Error('offline');
  assert.deepEqual(await session.submit(() => Promise.reject(failure)), { status: 'error', error: failure, current: true });
  assert.equal(session.busy, false, 'a failure frees the session too');
});

test('current is false after close/open', async () => {
  const reopenings = { close: s => s.close(), 'close, open': s => { s.close(); s.open(); }, open: s => s.open() };
  for (const [name, reopen] of Object.entries(reopenings)) {
    for (const settle of ['resolve', 'reject']) {
      const session = new channelForm.FormSession();
      session.open();
      const d = deferred();
      const pending = session.submit(() => d.promise);
      reopen(session);
      d[settle](new Error('late'));
      assert.equal((await pending).current, false, `${name}, then ${settle}`);
    }
  }
});

test('add submission is single-flight and can retry after failure', async () => {
  const h = formsDom(); h.ctx.openAdd();
  const pending = h.submit('addForm');
  h.submit('addForm');
  assert.equal(h.calls.length, 1);
  assert.equal(h.node('addForm').button.disabled, true);
  h.calls[0].reject(new Error('offline')); await pending;
  assert.equal(h.node('addForm').button.disabled, false);
  const retry = h.submit('addForm');
  assert.equal(h.calls.length, 2);
  h.calls[1].resolve({ id: 'created' }); await retry;
  assert.equal(h.node('addForm').resets, 1);
});

for (const nextID of ['b', 'a']) test(`saving A cannot close a new edit session for ${nextID}`, async () => {
  const h = formsDom(); h.ctx.openEdit('a');
  const pending = h.submit('editForm');
  h.ctx.closeEdit(); h.ctx.openEdit(nextID);
  h.calls[0].resolve({ restarted: false }); await pending;
  assert.equal(h.node('editOverlay').classList.contains('open'), true);
  const next = h.submit('editForm');
  assert.equal(h.calls[1].args[0], nextID);
  h.calls[1].resolve({}); await next;
});

test('closing the add drawer keeps its draft; only a created channel empties the form', async () => {
  const h = formsDom(); h.ctx.openAdd();
  h.ctx.closeAdd();
  assert.equal(h.node('addOverlay').classList.contains('open'), false);
  assert.equal(h.node('addForm').resets, 0, 'closed: what was typed is still there');
  h.ctx.openAdd();
  assert.equal(h.node('addForm').resets, 0, 'and reopening does not clear it either');
  const pending = h.submit('addForm');
  h.calls[0].resolve({ id: 'created' }); await pending;
  assert.equal(h.node('addForm').resets, 1);
});

test('old create response does not reset or close a reopened add drawer', async () => {
  const h = formsDom(); h.ctx.openAdd();
  const pending = h.submit('addForm');
  h.ctx.closeAdd(); h.ctx.openAdd();
  h.calls[0].resolve({ id: 'created' }); await pending;
  assert.equal(h.node('addOverlay').classList.contains('open'), true);
  assert.equal(h.node('addForm').resets, 0);
});

// A poller on a clock and a fetch the test controls. fire(delay) runs the timer
// set for that delay and returns what it returns.
function pollerRig({ hidden = false } = {}) {
  const timers = new Map(), requests = [], gateway = [], outages = [], renders = [];
  const rig = { hidden, recovers: 0 };
  let next = 0;
  const clock = {
    setTimeout(fn, delay) { timers.set(++next, { fn, delay }); return next; },
    clearTimeout(id) { timers.delete(id); },
  };
  const poller = dashboard.createPoller({
    fetch(signal) {
      const d = deferred(); requests.push({ ...d, signal });
      signal.addEventListener('abort', () => d.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      return d.promise;
    },
    render: data => renders.push(data),
    onOutage: (kind, text, detail) => outages.push(detail ? [kind, text, detail] : [kind, text]),
    onRecover: () => { rig.recovers++; },
    onHealth: ok => gateway.push(ok),
    isHidden: () => rig.hidden,
    clock,
  });
  const delays = () => [...timers.values()].map(t => t.delay);
  const fire = delay => {
    const [id, t] = [...timers.entries()].find(([, x]) => x.delay === delay);
    timers.delete(id);
    return t.fn();
  };
  return Object.assign(rig, { poller, requests, gateway, outages, renders, delays, fire });
}
const polled = { channels: {}, exports: null };

test('hung poll times out, reports outage, and resumes after retry', async () => {
  const h = pollerRig();
  const pending = h.poller.start();
  assert.ok(h.delays().includes(10000), 'poll must have a deadline');
  h.fire(10000); await pending;
  assert.equal(h.requests[0].signal.aborted, true);
  assert.deepEqual(h.gateway, [false]);
  assert.deepEqual(h.outages, [['load-failed', '取得頻道狀態逾時']], 'the list says why, and the toast does not repeat it');
  assert.deepEqual(h.delays(), [5000]);
  const recovered = h.fire(5000);
  h.requests[1].resolve(polled); await recovered;
  assert.deepEqual(h.gateway, [false, true]);
  assert.deepEqual(h.delays(), [2000]);
  assert.deepEqual(h.renders, [polled]);
});

test('superseding a poll is silent and clears its deadline', async () => {
  const h = pollerRig();
  const old = h.poller.start();
  h.poller.now();
  const current = h.fire(0);
  await old;
  assert.equal(h.requests[0].signal.aborted, true);
  assert.deepEqual(h.gateway, []);
  h.requests[1].resolve(polled); await current;
  assert.deepEqual(h.gateway, [true]);
  assert.deepEqual(h.delays(), [2000]);
});

test('retryDelay is 5s, 10s, then 15s', () => {
  assert.deepEqual([1, 2, 3, 4, 10].map(dashboard.retryDelay), [5000, 10000, 15000, 15000, 15000]);
});

test('an outage is announced once and recovery once, with the backoff widening meanwhile', async () => {
  const h = pollerRig();
  const first = h.poller.start();
  h.requests[0].resolve(polled); await first;
  const failing = [];
  let wait = 2000;
  for (let i = 1; i <= 3; i++) {
    const next = h.fire(wait);
    h.requests[i].reject(new Error('HTTP 502')); await next;
    wait = h.delays()[0];
    failing.push(wait);
  }
  assert.deepEqual(failing, [5000, 10000, 15000]);
  assert.deepEqual(h.outages, [['toast', 'gateway 回應異常（HTTP 502），將持續重試…']], 'one notice for the whole outage');
  assert.equal(h.recovers, 0);
  const back = h.fire(15000);
  h.requests[4].resolve(polled); await back;
  assert.equal(h.recovers, 1);
  const again = h.fire(2000);
  h.requests[5].resolve(polled); await again;
  assert.equal(h.recovers, 1, 'an ordinary success is not a recovery');
  const down = h.fire(2000);
  h.requests[6].reject(new Error('HTTP 502')); await down;
  assert.equal(h.outages.length, 2, 'the next outage is announced again');
});

test('a hidden tab sends no request, and the next tick after it returns does', async () => {
  const h = pollerRig({ hidden: true });
  await h.poller.start();
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.delays(), [2000]);
  h.hidden = false;
  h.fire(2000);
  assert.equal(h.requests.length, 1);
});

test('stopping aborts the request in flight and schedules nothing more', async () => {
  const h = pollerRig();
  const pending = h.poller.start();
  h.poller.stop(); await pending;
  assert.equal(h.requests[0].signal.aborted, true);
  assert.deepEqual(h.delays(), []);
  assert.deepEqual(h.gateway, []);
});

// ── overlay.js ──────────────────────────────────────────────────────────────

// An overlay whose dismiss closes it, as every user's does, and counts the calls.
function dismissing(page, id, { safe = false, field = false } = {}) {
  const el = page.overlays[id] || page.overlay(id, { safe, field });
  const o = { el, dismissed: 0 };
  o.open = () => page.overlayNs.openOverlay(el, { dismiss: () => { o.dismissed++; page.overlayNs.closeOverlay(el); } });
  o.close = () => page.overlayNs.closeOverlay(el);
  return o;
}

test('an overlay takes focus on open: its safe choice, else its first field, else focus stays', () => {
  const page = overlayPage();
  const trigger = page.onPage('trigger');
  const set = () => { page.document.activeElement = trigger; };

  set(); const del = dismissing(page, 'deleteOverlay'); del.open();
  assert.equal(del.el.classList.contains('open'), true);
  assert.equal(page.document.activeElement, del.el.safe, 'the safe choice takes focus');
  del.close();

  set(); const add = dismissing(page, 'addOverlay'); add.open();
  assert.equal(page.document.activeElement, add.el.field, 'a form starts on its first field');
  add.close();

  const both = dismissing(page, 'both', { safe: true, field: true });
  set(); both.open();
  assert.equal(page.document.activeElement, both.el.safe, 'the safe choice wins over a field');
  both.close();

  set(); const none = dismissing(page, 'exportOverlay'); none.open();
  assert.equal(none.el.classList.contains('open'), true);
  assert.equal(page.document.activeElement, trigger, 'with nothing to focus, focus stays where it was');
});

test('closing the top overlay hands focus back to what had it, after the page is usable again, unless that left the page', () => {
  const page = overlayPage();
  const trigger = page.onPage('trigger');
  page.document.activeElement = trigger;
  const del = dismissing(page, 'deleteOverlay'); del.open();
  del.close();
  assert.equal(del.el.classList.contains('open'), false);
  assert.equal(page.document.activeElement, trigger, 'an inert page takes no focus, so inert must be cleared first');
  assert.deepEqual(page.log.filter(l => l.endsWith('blocked')), []);

  // A trigger that left the page (its item was deleted) is not focused.
  const gone = page.onPage('gone');
  page.document.activeElement = gone;
  del.open(); gone.isConnected = false;
  del.close();
  assert.equal(page.document.activeElement, del.el.safe, 'focus is not moved to a disconnected element');
  assert.equal(page.log.includes('gone: blocked'), false);
  assert.equal(page.log.filter(l => l === 'gone').length, 0);

  // Closing an overlay that is not open does nothing.
  page.document.activeElement = trigger;
  const before = page.log.length;
  del.close();
  assert.equal(page.log.length, before);
  assert.deepEqual(page.inertIds(), []);
});

test('closing an overlay that is not on top moves no focus, and the one on top gives back what it remembered', () => {
  const page = overlayPage();
  const trigger = page.onPage('trigger');
  page.document.activeElement = trigger;
  const edit = dismissing(page, 'editOverlay'); edit.open();
  const confirm = dismissing(page, 'confirmOverlay'); confirm.open();
  const before = page.log.length;
  edit.close();
  assert.equal(page.log.length, before, 'no focus moved');
  assert.equal(page.document.activeElement, confirm.el.safe);
  assert.deepEqual(page.openIds(), ['confirmOverlay']);
  assert.deepEqual(page.inertIds(), page.inertExcept('confirmOverlay'), 'the page stays behind the one still open');
  confirm.close();
  assert.equal(page.document.activeElement, edit.el.field, 'it remembered the field that had focus when it opened');
});

test('Escape dismisses the top overlay only, and does nothing when none is open', () => {
  const page = overlayPage();
  page.press('Escape');
  const add = dismissing(page, 'addOverlay'); add.open();
  const del = dismissing(page, 'deleteOverlay'); del.open();
  page.press('a'); page.press('Enter');
  assert.deepEqual([add.dismissed, del.dismissed], [0, 0], 'other keys do nothing');
  page.press('Escape');
  assert.deepEqual([add.dismissed, del.dismissed], [0, 1]);
  assert.deepEqual(page.openIds(), ['addOverlay']);
  page.press('Escape');
  assert.deepEqual([add.dismissed, del.dismissed], [1, 1]);
  page.press('Escape');
  assert.deepEqual([add.dismissed, del.dismissed], [1, 1]);
});

test('a click on the top overlay\'s backdrop dismisses it; one inside its drawer or on a lower backdrop does not', () => {
  const page = overlayPage();
  const add = dismissing(page, 'addOverlay'); add.open();
  const del = dismissing(page, 'deleteOverlay'); del.open();
  page.click(add.el);
  assert.equal(add.dismissed, 0, 'the backdrop of an overlay that is not on top');
  page.click(del.el.drawer);
  page.click(page.shell);
  assert.equal(del.dismissed, 0, 'a click inside the drawer is not outside it');
  page.click(del.el);
  assert.equal(del.dismissed, 1);
  assert.deepEqual(page.openIds(), ['addOverlay']);
  page.click(add.el);
  assert.equal(add.dismissed, 1);
  page.click(add.el);
  assert.equal(add.dismissed, 1, 'nothing is open any more');
});

test('while an overlay is open the page and every overlay below the top are inert, and the toast never is', () => {
  const page = overlayPage();
  assert.deepEqual(page.inertIds(), []);
  const add = dismissing(page, 'addOverlay'); add.open();
  assert.deepEqual(page.inertIds(), page.inertExcept('addOverlay'));
  const del = dismissing(page, 'deleteOverlay'); del.open();
  assert.deepEqual(page.inertIds(), page.inertExcept('deleteOverlay'));
  assert.equal(page.msg.inert, false, 'the toast stays usable over a drawer');
  del.close();
  assert.deepEqual(page.inertIds(), page.inertExcept('addOverlay'));
  add.close();
  assert.deepEqual(page.inertIds(), [], 'the last close makes the page usable again');
  assert.equal(page.msg.inert, false);
});

test('opening an overlay that is open changes nothing: its place, its remembered focus, its focus', () => {
  const page = overlayPage();
  const trigger = page.onPage('trigger');
  page.document.activeElement = trigger;
  const add = dismissing(page, 'addOverlay'); add.open();
  const del = dismissing(page, 'deleteOverlay'); del.open();
  const logged = page.log.length;
  add.open(); del.open();
  assert.equal(page.log.length, logged, 'no refocus');
  assert.equal(page.document.activeElement, del.el.safe);
  page.press('Escape');
  assert.deepEqual([add.dismissed, del.dismissed], [0, 1], 'the order did not change');
  add.close();
  assert.equal(page.document.activeElement, trigger, 'the remembered focus is still the first one');
});

test('markFilter presses the active pill only, and 異常 comes right after 全部', () => {
  const html = pageHTML();
  const markup = [...html.matchAll(/class="pill[^"]*" data-filter="(\w+)" aria-pressed="(\w+)"/g)];
  const names = markup.map(m => m[1]);
  // 異常 is second, so it is on screen on a phone, where the row scrolls sideways.
  assert.deepEqual(names, ['all', 'degraded', 'live', 'ingesting', 'vod', 'stopped']);
  // The page starts on 全部, and says so the way markFilter does.
  assert.deepEqual(markup.map(m => m[2]), ['true', 'false', 'false', 'false', 'false', 'false']);
  for (const active of names) {
    const pills = names.map(n => {
      const el = { attrs: {}, dataset: { filter: n } };
      el.setAttribute = (name, value) => { el.attrs[name] = value; };
      return el;
    });
    dashboard.markFilter(pills, active);
    assert.deepEqual(pills.map(p => p.attrs), names.map(n => ({ 'aria-pressed': n === active ? 'true' : 'false' })));
  }
});

test('the edit drawer warns of a restart only while a restart-forcing field differs', () => {
  const h = formsDom({ config: { title: '舊標題', source_url: 'https://a.example/x.mpd' }, channel: { restart_fields: ['source_url'] } });
  const note = h.node('editRestartNote'), form = h.node('editForm');
  h.ctx.openEdit('a');
  assert.equal(note.hidden, true, 'nothing changed yet');
  form.elements.title.value = '新標題';
  form.listeners.input();
  assert.equal(note.hidden, true, 'a title change restarts nothing');
  form.elements.source_url.value = 'https://b.example/x.mpd';
  form.listeners.input();
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /^儲存後會重啟此頻道（.+ 已變更），播放會短暫中斷。$/);
  form.elements.source_url.value = 'https://a.example/x.mpd';
  form.listeners.change();
  assert.equal(note.hidden, true, 'put back, the save restarts nothing');
  form.elements.source_url.value = 'https://b.example/x.mpd';
  form.listeners.input();
  h.ctx.closeEdit();
  assert.equal(note.hidden, true, 'a closed drawer leaves no warning for the next channel');
});

test('the stylesheet has one rule each for a message box, the focus ring and a list placeholder, and takes heights and corners from tokens', () => {
  const dir = `${__dirname}/static/admin`;
  const css = fs.readFileSync(`${dir}/admin.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => [sel.trim().replace(/\s+/g, ' '), body]);

  // Every boxed message, on the page and in a dialog, is a .note in a tone the
  // stylesheet colours. The login page's is held to its classes by its own
  // test in internal/httpapi.
  const users = ['static/admin/index.html', 'static/admin/js/dialog.js'];
  const tones = users.map(f => [...fs.readFileSync(`${__dirname}/${f}`, 'utf8').matchAll(/(?:class="|className = ')note ?([\w-]*)/g)].map(m => m[1]));
  tones.forEach((found, i) => assert.ok(found.length > 0, `${users[i]} shows a note`));
  assert.deepEqual([...new Set(tones.flat())].sort(), ['err', 'warn']);
  for (const tone of ['err', 'warn']) assert.equal(rules.filter(([sel]) => sel === `.note.${tone}`).length, 1);

  // One ring for whatever has the focus. Only the search box's own input
  // drops it, because the box around it draws the ring.
  const outlines = rules.filter(([, body]) => /(^|[;\s])outline:/.test(body)).map(([sel, body]) => [sel, body.match(/(?:^|[;\s])outline:\s*([^;]+)/)[1].trim()]);
  assert.deepEqual(outlines, [
    [':focus-visible, .search:focus-within, .segmented input:focus-visible + span', '2px solid var(--accent)'],
    ['.search input', 'none'],
  ]);

  // Controls take their height from a token; what still has a literal height
  // of a control's size is not a control.
  assert.match(css, /--h-sm: 28px;\s*--h-md: 32px;\s*--h-lg: 36px;\s*--h-touch: 44px;/);
  const literal = rules.flatMap(([sel, body]) => [...body.matchAll(/(?:^|[;\s])(?:min-)?height:\s*(\d+)px/g)]
    .filter(m => Number(m[1]) >= 24).map(m => `${sel} ${m[1]}`));
  assert.deepEqual(literal, ['.topbar 56', '.brand-mark 28']);

  // Corners come from the radius tokens; only a dot is rounded by a literal.
  const radii = rules.flatMap(([, body]) => [...body.matchAll(/border-radius:\s*([^;}]+)/g)].map(m => m[1].trim()));
  assert.ok(radii.length > 20);
  assert.deepEqual([...new Set(radii.filter(r => !/^var\(--radius-(sm|md|lg|pill)\)$/.test(r)))], ['50%']);

  // A disabled button does not light up under the pointer.
  assert.deepEqual(rules.filter(([, body]) => /filter:\s*brightness/.test(body)).map(([sel]) => sel), ['.btn:hover:not(:disabled)']);

  // What stands in for the items is .empty, alone or as .empty.state, and
  // every class a script or the page gives one has its rule, written once.
  const sources = ['index.html', 'js/items.js', 'js/main.js'].map(f => fs.readFileSync(`${dir}/${f}`, 'utf8')).join('\n');
  const placeholders = [...sources.matchAll(/(?:class="|className = ')(empty[^"']*)["']/g)].map(m => m[1]).sort();
  assert.deepEqual(placeholders, ['empty', 'empty filtered', 'empty state', 'empty state failed']);
  for (const sel of ['.empty', '.empty.state', '.empty.state p', '.empty.state.failed p']) {
    assert.equal(rules.filter(([s]) => s === sel).length, 1, `${sel} has one rule`);
  }
  assert.equal(rules.filter(([s]) => /empty-state/.test(s)).length, 0);
});

test('an item shows when it passes the chip and the search', () => {
  const { matchesFilter } = itemViewModule;
  const item = { mode: 'static_ingesting', degraded: false, search: 'sports 體育台' };
  assert.equal(matchesFilter(item, 'all', ''), true);
  assert.equal(matchesFilter(item, 'ingesting', ''), true);
  assert.equal(matchesFilter(item, 'live', ''), false);
  assert.equal(matchesFilter(item, 'degraded', ''), false);
  assert.equal(matchesFilter({ ...item, degraded: true }, 'degraded', ''), true);
  assert.equal(matchesFilter(item, 'all', 'sport'), true);
  assert.equal(matchesFilter(item, 'all', 'news'), false);
  assert.equal(matchesFilter(item, 'live', 'sport'), false, 'both must pass');
  assert.equal(matchesFilter({ ...item, search: undefined }, 'all', 'x'), false);
});

test('field visibility follows source type and key mode', () => {
  const show = (type, mode) => {
    const v = channelForm.fieldVisibility({ source_type: type, key_mode: mode });
    return { keys: v['keys-field'], drm: v['drm-section'], placeholder: channelForm.sourceURLPlaceholder(type) };
  };
  assert.deepEqual(show('dash', 'decrypt'), { keys: true, drm: true, placeholder: 'https://cdn.example.com/stream.mpd' });
  assert.equal(show('dash', 'passthrough').keys, false);
  const hls = show('hls', 'decrypt');
  assert.equal(hls.keys, false); assert.equal(hls.drm, false);
  assert.equal(hls.placeholder, 'https://cdn.example.com/master.m3u8');
  assert.equal(show('dash', 'passthrough').drm, true);
});

// What the add or edit form submits with every DRM field filled in and one
// licence header row, as the request body.
const licenceFields = ['enable_playready', 'playready_license_url', 'enable_widevine', 'widevine_license_url', 'forward_client_ip'];
function licenceBody(prefix, type) {
  return channelForm.channelBody({
    source_type: type, source_url: 'https://origin.example/x',
    playready_license_url: 'https://pr.example', widevine_license_url: 'https://wv.example',
    enable_playready: true, enable_widevine: true, forward_client_ip: true, history: 'limited', history_max_age: '168h', history_max_bytes: '500GiB',
    fetch_headers: [], license_headers: [{ name: 'X-Licence', value: 'secret' }],
  }, prefix === 'edit' ? {} : null);
}

test('an HLS source submits no licence fields or headers', () => {
  for (const prefix of ['add', 'edit']) {
    const hls = licenceBody(prefix, 'hls');
    for (const name of [...licenceFields, 'license_headers']) assert.equal(name in hls, false, `${prefix}: HLS sent ${name}`);
    const dash = licenceBody(prefix, 'dash');
    assert.equal(dash.playready_license_url, 'https://pr.example', `${prefix}: DASH after HLS lost its licence URL`);
    assert.deepEqual(dash.license_headers, [{ name: 'X-Licence', value: 'secret' }], `${prefix}: DASH after HLS lost its licence headers`);
  }
});

test('a DASH source submits every licence field and header', () => {
  for (const prefix of ['add', 'edit']) {
    const dash = licenceBody(prefix, 'dash');
    assert.deepEqual({
      enable_playready: dash.enable_playready, enable_widevine: dash.enable_widevine,
      playready_license_url: dash.playready_license_url, widevine_license_url: dash.widevine_license_url,
      forward_client_ip: dash.forward_client_ip, license_headers: dash.license_headers,
    }, {
      enable_playready: true, enable_widevine: true,
      playready_license_url: 'https://pr.example', widevine_license_url: 'https://wv.example',
      forward_client_ip: true, license_headers: [{ name: 'X-Licence', value: 'secret' }],
    }, `${prefix}: DASH lost a licence field`);
  }
});

// A new channel signals no DRM system unless the operator ticks it, and the
// request says so rather than leaving the switches to the server's default.
test('the DRM boxes start unticked, and an unticked box is sent as false', () => {
  const html = pageHTML();
  for (const name of ['enable_playready', 'enable_widevine']) {
    const input = html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`));
    assert.ok(input, `index.html has no ${name} box`);
    assert.doesNotMatch(input[0], /\bchecked\b/, `${name} starts ticked`);
  }
  for (const prefix of ['add', 'edit']) {
    const body = channelForm.channelBody({ source_type: 'dash', source_url: 'https://origin.example/x',
      enable_playready: false, enable_widevine: false, forward_client_ip: false, fetch_headers: [], license_headers: [] },
    prefix === 'edit' ? {} : null);
    assert.deepEqual([body.enable_playready, body.enable_widevine], [false, false], `${prefix}: unticked boxes not sent as false`);
  }
});

// An edit replaces the channel's config. Where the DRM section does not apply
// (an HLS source) the form has no say in the switches, so an edit sends them
// as the channel has them: a save never changes them unless the operator did.
test('an edit of an HLS channel sends its stored DRM switches; a DASH edit sends the boxes', () => {
  const values = type => ({ source_type: type, source_url: 'https://origin.example/x', enable_playready: false,
    enable_widevine: true, fetch_headers: [], license_headers: [] });
  const switches = b => [b.enable_playready, b.enable_widevine];
  for (const stored of [{ enable_playready: true, enable_widevine: true }, { enable_playready: false, enable_widevine: false }]) {
    const hls = channelForm.channelBody(values('hls'), stored);
    assert.deepEqual(switches(hls), [stored.enable_playready, stored.enable_widevine]);
    const dash = channelForm.channelBody(values('dash'), stored);
    assert.deepEqual(switches(dash), [false, true], 'a DASH edit sends what the boxes say');
  }
  // A create has no stored channel: an HLS source sends neither (the default, off).
  const create = channelForm.channelBody(values('hls'));
  assert.equal('enable_playready' in create || 'enable_widevine' in create, false);
});

test('saving the edit form of an HLS channel sends the switches it was loaded with', async () => {
  const FormData = class { constructor(f) { this.f = f; } entries() { return Object.entries(this.f.elements).filter(([, e]) => !e.disabled && typeof e.value === 'string').map(([k, e]) => [k, e.value]); } };
  for (const on of [true, false]) {
    const h = formsDom({ FormData, config: { source_type: 'hls', key_mode: 'passthrough', source_url: 'https://origin.example/x.m3u8', enable_playready: on, enable_widevine: on } });
    h.ctx.openEdit('a');
    const saved = h.submit('editForm');
    const body = h.calls[0].args[1];
    assert.deepEqual([body.enable_playready, body.enable_widevine], [on, on]);
    h.calls[0].resolve({}); await saved;
  }
});

// The same goes for the rest of the DRM section: an HLS edit cannot see the
// licence URLs, headers or forward-client-IP box, so it sends them as stored
// rather than leaving them out, which would clear them.
const STORED_DRM = {
  enable_playready: true, enable_widevine: false,
  playready_license_url: 'https://pr.example/license', widevine_license_url: 'https://wv.example/license',
  license_headers: [{ name: 'X-Licence', value: 'secret' }], forward_client_ip: true,
};
const DRM_REST = ['playready_license_url', 'widevine_license_url', 'license_headers', 'forward_client_ip'];

test('an edit of an HLS channel sends its stored licence URLs, headers and forward_client_ip', () => {
  const values = type => ({ source_type: type, source_url: 'https://origin.example/x', fetch_headers: [], license_headers: [] });
  const hls = channelForm.channelBody(values('hls'), STORED_DRM);
  assert.deepEqual(DRM_REST.map(k => hls[k]), DRM_REST.map(k => STORED_DRM[k]));
  // Nothing stored: nothing sent, and an empty list or URL is nothing.
  for (const stored of [{}, { playready_license_url: '', widevine_license_url: '', license_headers: [] }]) {
    const none = channelForm.channelBody(values('hls'), stored);
    for (const k of ['playready_license_url', 'widevine_license_url', 'license_headers']) assert.equal(k in none, false, `sent ${k}`);
    assert.equal('forward_client_ip' in none, false);
  }
  // A DASH edit sends what the form says, whatever is stored; an HLS create has no stored channel.
  const dash = channelForm.channelBody({ ...values('dash'), playready_license_url: 'https://new.example', forward_client_ip: false },
    STORED_DRM);
  assert.deepEqual([dash.playready_license_url, dash.forward_client_ip, 'widevine_license_url' in dash, 'license_headers' in dash],
    ['https://new.example', false, false, true]);
  assert.deepEqual(dash.license_headers, []);
  const create = channelForm.channelBody(values('hls'));
  for (const k of DRM_REST) assert.equal(k in create, false, `an HLS create sent ${k}`);
});

test('saving the edit form of an HLS channel sends the licence settings it was loaded with', async () => {
  const FormData = class { constructor(f) { this.f = f; } entries() { return Object.entries(this.f.elements).filter(([, e]) => !e.disabled && typeof e.value === 'string').map(([k, e]) => [k, e.value]); } };
  const h = formsDom({ FormData, config: { source_type: 'hls', key_mode: 'passthrough', source_url: 'https://origin.example/x.m3u8', ...STORED_DRM } });
  h.ctx.openEdit('a');
  const saved = h.submit('editForm');
  const body = h.calls[0].args[1];
  assert.deepEqual(DRM_REST.map(k => body[k]), DRM_REST.map(k => STORED_DRM[k]));
  h.calls[0].resolve({}); await saved;
});

// An edit replaces the config, so a field the form does not load, or does not
// send, is cleared by a save that never touched it. The fields are the Go
// Config's own, less those an edit has no say in (mergedOperatorConfig): a new
// one fails here until the form carries it.
const NOT_AN_EDITS = ['enabled', 'is_vod', 'key_mode', 'content_keys'];
const operatorFields = () => Object.keys(names.types.Config).filter(k => !NOT_AN_EDITS.includes(k));
// A value no default has, by the type the names file gives the field.
const sampleOf = { string: k => `${k} value`, bool: () => true, '[]Header': k => [{ name: `X-${k}`, value: 'v' }] };
const fullConfig = (over, flip = {}) => ({
  ...Object.fromEntries(operatorFields().map(k => [k, sampleOf[names.types.Config[k]](k)])),
  key_mode: 'passthrough', ...flip, ...over,
});

test('an edit sends every field of the channel back as it was loaded', () => {
  const histories = [
    { history: 'limited', history_max_age: '168h', history_max_bytes: '500GiB' },
    { history: 'all', history_max_age: undefined, history_max_bytes: undefined },
  ];
  const off = { enable_playready: false, enable_widevine: false, forward_client_ip: false };
  for (const source_type of ['dash', 'hls']) {
    for (const history of histories) {
      for (const flip of [{}, off]) {
        const cfg = JSON.parse(JSON.stringify(fullConfig({ source_type, ...history }, flip)));
        const body = plain(channelForm.channelBody(channelForm.loadedValues(cfg, null), cfg));
        const label = `${source_type}, history ${cfg.history}`;
        for (const k of operatorFields()) assert.deepEqual(body[k], cfg[k], `${label}: an unchanged save sends another ${k}`);
      }
    }
  }
  // Limits the operator just took away are not carried over as stored: the
  // server refuses them under another mode.
  const limited = fullConfig({ source_type: 'dash', ...histories[0] });
  for (const history of ['all', 'window']) {
    const changed = channelForm.channelBody({ ...channelForm.loadedValues(limited, null), history }, limited);
    assert.equal(changed.history, history);
    assert.equal('history_max_age' in changed || 'history_max_bytes' in changed, false, `${history} sent the stored limits`);
  }
  // What was empty is sent empty or left out, never as something.
  const bare = { source_type: 'dash', source_url: 'https://o.example/x', key_mode: 'passthrough', history: 'all' };
  const body = plain(channelForm.channelBody(channelForm.loadedValues(bare, null), bare));
  for (const k of operatorFields().filter(k => !(k in bare))) {
    const empty = { string: '', bool: false, '[]Header': [] }[names.types.Config[k]];
    if (k in body) assert.deepEqual(body[k], empty, `${k} was empty and is sent as ${JSON.stringify(body[k])}`);
  }
});

// The table, the Go Config and the template name the same fields, and each
// field of a block that can be hidden says so.
test('the form\'s field table is the Config\'s fields and the template\'s controls', () => {
  const table = channelForm.FIELDS;
  const sorted = list => [...list].sort();
  assert.deepEqual(sorted(table.map(f => f.name)), sorted([...operatorFields(), 'key_mode', 'content_keys']));
  const tpl = templateHTML(pageHTML(), 'channelFieldsTpl');
  // Each control with the blocks (div with a data-role) it stands in.
  const controls = new Map(), rows = new Map(), open = [];
  for (const m of tpl.matchAll(/<(\/?)(div|input|select|textarea)\b([^>]*)>/g)) {
    const role = (m[3].match(/data-role="([\w-]+)"/) || [])[1];
    if (m[2] === 'div') {
      if (m[1]) open.pop(); else { open.push(role); if (role) rows.set(role, open.slice(0, -1)); }
    } else if (!m[1]) {
      controls.set(m[3].match(/\bname="(\w+)"/)[1], { type: (m[3].match(/type="(\w+)"/) || [])[1], blocks: [...open] });
    }
  }
  assert.equal(open.length, 0, 'the template\'s divs are not balanced');
  const sections = Object.keys(channelForm.fieldVisibility({}));
  const sectionOf = blocks => blocks.find(b => sections.includes(b));
  for (const f of table) {
    if (f.kind === 'headers') {
      assert.ok(rows.has(f.rows), `the template has no rows ${f.rows} for ${f.name}`);
      assert.equal(sectionOf(rows.get(f.rows)), f.section, `the block of ${f.name}`);
      continue;
    }
    assert.ok(controls.has(f.name), `the template has no control for ${f.name}`);
    assert.equal(controls.get(f.name).type === 'checkbox', f.kind === 'checkbox', `the kind of ${f.name}`);
    assert.equal(sectionOf(controls.get(f.name).blocks), f.section, `the block of ${f.name}`);
  }
  assert.equal(controls.size, table.filter(f => f.kind !== 'headers').length, 'a control the table does not name');
});

// The headers for the licence servers go with the DRM section: what is typed
// there would not be sent for an HLS source.
test('an HLS source shows no licence headers, and a DASH source shows them', () => {
  for (const [type, hidden] of [['hls', true], ['dash', false]]) {
    const h = formsDom({ config: { source_type: type, key_mode: 'passthrough', source_url: 'https://o.example/x' } });
    h.ctx.openEdit('a');
    assert.equal(h.node('editLicenseHeadersSection').hidden, hidden, type);
    assert.equal(h.node('editDrmSection').hidden, hidden, type);
  }
});

test('opening the edit form writes every loaded value to its control', () => {
  const cfg = fullConfig({ source_type: 'dash', history: 'limited', history_max_age: '168h', history_max_bytes: '500GiB' });
  const h = formsDom({ config: cfg });
  const controls = h.node('editForm').elements;
  h.ctx.openEdit('a');
  const loaded = channelForm.loadedValues(cfg, null);
  for (const f of channelForm.FIELDS) {
    if (f.kind === 'keys') continue;
    if (f.kind === 'headers') {
      const list = h.node(channelForm.fieldIds('edit')[f.rows]).children;
      assert.deepEqual(list.map(r => [r.querySelector('.hdr-name').value, r.querySelector('.hdr-value').value]),
        loaded[f.name].map(x => [x.name, x.value]), f.name);
    } else {
      assert.equal(f.kind === 'checkbox' ? controls[f.name].checked : controls[f.name].value, loaded[f.name], f.name);
    }
  }
});

// A licence URL typed while its system's box is unticked is saved all the same,
// but the manifest then does not signal that system and the licence proxy
// refuses it. The form says so next to the field.
test('a licence URL typed while its system is unticked earns a hint; nothing else does', () => {
  const hints = v => channelForm.drmHints({ source_type: 'dash', enable_playready: false, enable_widevine: false,
    playready_license_url: '', widevine_license_url: '', ...v });
  const none = { 'playready-hint': false, 'widevine-hint': false };
  assert.deepEqual(hints({}), none);
  assert.deepEqual(hints({ playready_license_url: 'https://pr.example' }), { ...none, 'playready-hint': true });
  assert.deepEqual(hints({ widevine_license_url: 'https://wv.example' }), { ...none, 'widevine-hint': true });
  assert.deepEqual(hints({ playready_license_url: 'https://pr.example', widevine_license_url: 'https://wv.example' }),
    { 'playready-hint': true, 'widevine-hint': true });
  assert.deepEqual(hints({ playready_license_url: 'https://pr.example', enable_playready: true }), none, 'a ticked box needs no hint');
  assert.deepEqual(hints({ widevine_license_url: 'https://wv.example', enable_playready: true }), { ...none, 'widevine-hint': true },
    'each system has its own box');
  assert.deepEqual(hints({ playready_license_url: '  ', widevine_license_url: '' }), none, 'a blank URL is no URL');
  assert.deepEqual(hints({ source_type: 'hls', playready_license_url: 'https://pr.example', widevine_license_url: 'https://wv.example' }),
    none, 'an HLS source has no DRM section');
});

test('each licence URL has a hidden hint beside it in the shared fields', () => {
  const html = pageHTML();
  const fields = templateHTML(html, 'channelFieldsTpl');
  for (const [role, input, system] of [['playready-hint', 'playready_license_url', 'PlayReady'], ['widevine-hint', 'widevine_license_url', 'Widevine']]) {
    const field = fields.match(new RegExp(`<input name="${input}"[^>]*>\\s*<span class="hint" data-role="${role}" hidden>([^<]*)</span>\\s*</div>`));
    assert.ok(field, `${input} is followed by a hidden ${role} in its field`);
    assert.equal(field[1], `${system} 尚未啟用：manifest 不會標示它，授權請求也會被拒絕。勾選上方的 ${system} 即可啟用。`);
  }
});

for (const prefix of ['add', 'edit']) test(`the ${prefix} form shows the licence hint live, and not for an HLS source`, () => {
  const h = formsDom({ config: { source_type: 'dash', key_mode: 'passthrough', source_url: 'https://o.example/x.mpd' } });
  if (prefix === 'add') h.ctx.openAdd(); else h.ctx.openEdit('a');
  const form = h.node(`${prefix}Form`), el = form.elements;
  const shown = () => ['PlayReady', 'Widevine'].map(n => !h.node(`${prefix}${n}Hint`).hidden);
  const touch = type => form.dispatch(type, {});
  assert.deepEqual(shown(), [false, false], 'nothing typed');
  el.widevine_license_url.value = 'https://wv.example'; touch('input');
  assert.deepEqual(shown(), [false, true], 'typed with the box unticked');
  el.enable_widevine.checked = true; touch('change');
  assert.deepEqual(shown(), [false, false], 'ticking the box hides it');
  el.enable_widevine.checked = false; touch('change');
  assert.deepEqual(shown(), [false, true], 'unticking brings it back');
  el.playready_license_url.value = 'https://pr.example'; touch('input');
  assert.deepEqual(shown(), [true, true]);
  el.widevine_license_url.value = ''; touch('input');
  assert.deepEqual(shown(), [true, false], 'clearing the URL hides it');
  el.source_type.value = 'hls'; h.node(`${prefix}SourceType`).dispatch('change', {});
  assert.deepEqual(shown(), [false, false], 'an HLS source has no DRM section');
  el.source_type.value = 'dash'; h.node(`${prefix}SourceType`).dispatch('change', {});
  assert.deepEqual(shown(), [true, false], 'and DASH has it again');
});

test('the licence hint is right when a form opens: an edit on a stored channel, an add drawer with a draft', () => {
  const stored = (type, on) => formsDom({ config: { source_type: type, key_mode: 'passthrough', source_url: 'https://o.example/x',
    playready_license_url: 'https://pr.example', widevine_license_url: 'https://wv.example', enable_playready: on, enable_widevine: false } });
  const shown = h => ['PlayReady', 'Widevine'].map(name => !h.node(`edit${name}Hint`).hidden);
  const open = (type, on) => { const h = stored(type, on); h.ctx.openEdit('a'); return shown(h); };
  assert.deepEqual(open('dash', false), [true, true], 'DASH, both URLs, both boxes off');
  assert.deepEqual(open('dash', true), [false, true], 'PlayReady ticked');
  assert.deepEqual(open('hls', false), [false, false], 'an HLS channel keeps its URLs unseen and unhinted');
  const h = formsDom();
  h.ctx.openAdd();
  h.node('addForm').elements.widevine_license_url.value = 'https://wv.example'; h.node('addForm').dispatch('input', {});
  h.ctx.closeAdd(); h.ctx.openAdd();
  assert.equal(h.node('addWidevineHint').hidden, false, 'the kept draft still shows it');
});

test('a licence URL with its box unticked is still saved as typed', async () => {
  const FormData = class { constructor(f) { this.f = f; } entries() { return Object.entries(this.f.elements).filter(([, e]) => !e.disabled && typeof e.value === 'string').map(([k, e]) => [k, e.value]); } };
  const h = formsDom({ FormData });
  h.ctx.openAdd();
  const el = h.node('addForm').elements;
  el.source_url.value = 'https://o.example/x.mpd'; el.widevine_license_url.value = 'https://wv.example'; h.node('addForm').dispatch('input', {});
  assert.equal(h.node('addWidevineHint').hidden, false);
  const saved = h.submit('addForm');
  const body = h.calls[0].args[0];
  assert.deepEqual([body.widevine_license_url, body.enable_widevine], ['https://wv.example', false]);
  h.calls[0].resolve({ id: 'c' }); await saved;
});

test('create form sends content keys as a list, only for dash decrypt', () => {
  const submit = (type, mode, text) => channelForm.channelBody(
    { source_type: type, key_mode: mode, content_keys: text, fetch_headers: [], license_headers: [] });
  assert.deepEqual(submit('dash', 'decrypt', ' k1:v1 \n\n k2:v2\n').content_keys, ['k1:v1', 'k2:v2']);
  assert.equal('content_keys' in submit('dash', 'decrypt', ''), false);
  assert.equal('content_keys' in submit('dash', 'passthrough', 'k1:v1'), false);
  assert.equal('content_keys' in submit('hls', 'decrypt', 'k1:v1'), false);
});

// A role the form looks up by id has to be in the template, and a role of the
// template to have an id: forms.js passes over some it does not find.
test('every data-role of the channel fields has its id, and the form writes the key mode description to the one the role gets', () => {
  const tpl = templateHTML(pageHTML(), 'channelFieldsTpl');
  const roles = [...tpl.matchAll(/data-role="([\w-]+)"/g)].map(m => m[1]);
  assert.deepEqual([...roles].sort(), Object.keys(channelForm.fieldIds('add')).sort());
  const h = formsDom();
  h.node('addForm').elements.key_mode.value = 'decrypt';
  h.ctx.applyVisibility('add');
  const id = channelForm.fieldIds('add')['key-mode-desc'];
  assert.ok(h.node(id), `the form does not know ${id}`);
  assert.equal(h.node(id).textContent, channelForm.keyModeDescription('decrypt'));
  assert.notEqual(h.node(id).textContent, '');
});

// The add-keys form is read by selector: without its box, a refused key says nothing.
test('the add-keys form of a channel has the box for its error and the field for the keys', () => {
  const tpl = templateHTML(pageHTML(), 'channelItemTpl');
  const form = tpl.match(/<form[^>]*\bdata-keys-form\b[^>]*>([\s\S]*?)<\/form>/)[1];
  assert.match(form, /data-f="keysError"/);
  assert.match(form, /<textarea name="content_keys"/);
});

test('add-keys form posts the lines and shows the server error on the detail', async () => {
  const h = formsDom();
  const box = { textContent: '', hidden: true };
  const area = { value: 'k1:v1\nk2:v2' };
  const form = {
    dataset: {}, elements: { content_keys: area }, button: { disabled: false },
    closest: () => ({ dataset: { channelId: 'ch1' } }),
    querySelector(sel) { return sel.includes('submit') ? this.button : box; },
    setAttribute() {},
  };
  const first = h.ctx.submitKeys(form);
  assert.deepEqual(plain(h.calls[0].args), ['ch1', ['k1:v1', 'k2:v2']]);
  assert.equal(form.button.disabled, true);
  h.calls[0].reject(Object.assign(new Error('content key already exists: KID 00'), { code: 'key_exists', field: 'content_keys', item: 1 })); await first;
  assert.equal(box.hidden, false);
  assert.equal(box.textContent, '無法新增金鑰：第 1 組金鑰的 KID 已經有金鑰，不能更改。', 'the server error, in words');
  assert.equal(area.value, 'k1:v1\nk2:v2', 'a rejected request keeps the text');
  assert.equal(form.button.disabled, false);

  const second = h.ctx.submitKeys(form);
  assert.equal(box.hidden, true);
  h.calls[1].resolve({ added_kids: ['a', 'b'] }); await second;
  assert.equal(area.value, '');

  area.value = '  \n';
  await h.ctx.submitKeys(form);
  assert.equal(h.calls.length, 2, 'blank input sends nothing');
  assert.equal(box.hidden, false);
});

// What a drawn note holds: per entry, its sentence and then its second lines.
const noteLines = el => el.children.map(entry => entry.children.map(c => c.textContent));

// The entries an item ref holds, as [sentence, ...second lines] each.
const entriesOf = ref => ref.entries.map(e => [e.text, ...e.details]);

test('decrypt warnings show on the detail in every mode, and only while running', () => {
  let refs;
  const warnings = [
    { period: '', adaptation_set: '1', kind: 'missing_key', kids: ['2020'], message: 'no content key held for these KIDs' },
    { period: '', kind: 'key_unmatched', kids: ['3030'], message: 'no init segment of this channel uses these keys' },
  ];
  refs = view({ running: true, mode: 'live', decrypt_warnings: warnings });
  assert.equal(refs.decryptWarning.hidden, false);
  assert.deepEqual(entriesOf(refs.decryptWarning), [
    ['解密警告（時段 —、軌道群組 1）：缺少這些 KID 的解密金鑰，內容維持加密或被略過。請在下方的「解密金鑰」新增。（KID：2020）',
      'no content key held for these KIDs'],
    ['解密警告：這些金鑰還沒有任何內容用到，請確認 KID 是否正確。（KID：3030）', 'no init segment of this channel uses these keys'],
  ], 'one entry per warning, the server words on its own line');
  assert.equal(refs.vodWarning.hidden, true, 'decrypt warnings are not VOD warnings');

  refs = view({ running: true, mode: 'vod', decrypt_warnings: [warnings[0]] });
  assert.equal(refs.decryptWarning.hidden, false);
  assert.equal(refs.decryptWarning.entries.length, 1);

  refs = view({ running: true, mode: 'live' });
  assert.equal(refs.decryptWarning.hidden, true);
  refs = view({ running: false, decrypt_warnings: warnings });
  assert.equal(refs.decryptWarning.hidden, true);
});

test('each decrypt warning kind says what it means, and an unknown kind says only that it cannot decrypt', () => {
  const entry = w => entriesOf(view({ running: true, mode: 'live', decrypt_warnings: [{ period: '0', message: 'm', ...w }] }).decryptWarning)[0];
  for (const [kind, sentence] of [
    ['missing_key', '缺少這些 KID 的解密金鑰，內容維持加密或被略過。請在下方的「解密金鑰」新增。'],
    ['unsupported_scheme', '不支援這種加密方式，內容維持加密。'],
    ['malformed', '加密資料的格式有問題，無法解密。'],
    ['key_unmatched', '這些金鑰還沒有任何內容用到，請確認 KID 是否正確。'],
    ['conversion_failed', '已存的內容沒能轉成明文，仍然維持加密。'],
    ['hls_closed', '還有內容維持加密，所以這個頻道不提供 HLS。'],
  ]) assert.deepEqual(entry({ kind }), [`解密警告：${sentence}`, 'm'], kind);
  assert.deepEqual(entry({ kind: 'brand_new' }), ['解密警告：無法解密。', 'brand_new: m'], 'an unknown kind');
  assert.deepEqual(entry({ kind: 'constructor' }), ['解密警告：無法解密。', 'constructor: m'], 'a kind that is a property name of Object');
  assert.deepEqual(entry({ kind: 'malformed', adaptation_set: '2', period: '0', kids: ['aa', 'bb'] }),
    ['解密警告（時段 0、軌道群組 2）：加密資料的格式有問題，無法解密。（KID：aa、bb）', 'm'], 'where and which KIDs');
  assert.deepEqual(entry({ kind: 'malformed', message: '' }), ['解密警告：加密資料的格式有問題，無法解密。'], 'no server words, no second line');
});

test('a source error says what failed by stage, and the server message goes below it', () => {
  const note = (stage, message = 'm') => entriesOf(view({ running: true, mode: 'live', progress: { source_error: { stage, message } } }).sourceError);
  assert.deepEqual(note('manifest', 'HTTP 404'), [['來源異常：無法讀取來源的 MPD，gateway 會持續重試。', 'HTTP 404']]);
  assert.deepEqual(note('playlist'), [['來源異常：無法讀取來源的播放清單，gateway 會持續重試。', 'm']]);
  assert.deepEqual(note('brand_new'), [['來源異常，gateway 會持續重試。', 'm']]);
  assert.deepEqual(note('toString'), [['來源異常，gateway 會持續重試。', 'm']]);
  assert.deepEqual(note('manifest', ''), [['來源異常：無法讀取來源的 MPD，gateway 會持續重試。']], 'no message, no second line');
  assert.equal(view({ running: true, mode: 'live', progress: {} }).sourceError.hidden, true);
});

test('the last segment error says what failed by stage, and where', () => {
  const note = err => entriesOf(view({ running: true, mode: 'live', progress: { last_segment_error: { message: 'm', ...err } } }).segError);
  for (const [stage, what] of [
    ['fetch', '下載片段失敗'], ['init', '讀取初始化片段失敗'], ['decrypt', '解密片段失敗'],
    ['validate', '片段內容不正確'], ['write', '片段寫入磁碟失敗'], ['brand_new', '處理片段失敗'],
  ]) assert.deepEqual(note({ stage, rep_id: 'v1', seg_no: 7 }), [[`最近一次片段錯誤：${what}（v1 #7）`, 'm']], stage);
  assert.deepEqual(note({ stage: 'fetch' }), [['最近一次片段錯誤：下載片段失敗', 'm']], 'no rep, no parentheses');
  assert.deepEqual(note({ stage: 'toString', rep_id: 'a', seg_no: 0 }), [['最近一次片段錯誤：處理片段失敗（a #0）', 'm']]);
});

test('VOD warnings say how many and what they mean, and list each warning below', () => {
  const note = (mode, vod_warnings) => entriesOf(view({ running: true, mode, vod_warnings }).vodWarning);
  assert.deepEqual(note('vod_failed', ['a', 'b']), [['轉成 VOD 失敗，過程中有 2 個問題。', 'a', 'b']]);
  assert.deepEqual(note('vod', ['a']), [['已轉成 VOD，但過程中有 1 個問題，部分內容可能無法播放，或在重啟後遺失。', 'a']]);
  assert.equal(view({ running: true, mode: 'vod', vod_warnings: [] }).vodWarning.hidden, true);
});

test('the origin signal reads as live or ended, and an unknown value shows nothing', () => {
  assert.equal(itemViewModule.sourceLabel({ origin_type: 'dynamic' }), '來源直播中');
  assert.equal(itemViewModule.sourceLabel({ origin_type: 'static' }), '來源已結束');
  assert.equal(itemViewModule.sourceLabel({ origin_type: 'brand_new' }), '');
  assert.equal(itemViewModule.sourceLabel({ origin_type: 'constructor' }), '');
  assert.equal(itemViewModule.sourceLabel({}), '');
  assert.equal(itemViewModule.sourceLabel(null), '');
  assert.equal(itemViewModule.sourceLabel({ poll_targets: 3, ended_targets: 1 }), '已結束 1/3 個播放清單');
});

test('a note that has not changed is left alone, and one that has is redrawn', () => {
  const html = pageHTML();
  const nodes = itemTemplates(html);
  const document = { getElementById: id => nodes[id] || null, createElement: fakeEl };
  const items = domHarness('items.js', { document, imports: itemsImports, ...syncTimers });
  const list = fakeEl();
  const data = message => ({ c: { config: { title: 'T' }, status: { running: true, mode: 'live', progress: { source_error: { stage: 'manifest', message } } } } });
  const note = () => list.children.find(c => c.dataset.channelId === 'c').querySelectorAll().find(r => r.dataset.f === 'sourceError');

  items.renderItems(list, plain(data('HTTP 404')), []);
  const first = note().children[0];
  assert.deepEqual(noteLines(note()), [['來源異常：無法讀取來源的 MPD，gateway 會持續重試。', '技術細節：HTTP 404']]);
  items.renderItems(list, plain(data('HTTP 404')), []);
  assert.equal(note().children[0], first, 'the same poll again: the same nodes');
  items.renderItems(list, plain(data('HTTP 500')), []);
  assert.deepEqual(noteLines(note()), [['來源異常：無法讀取來源的 MPD，gateway 會持續重試。', '技術細節：HTTP 500']]);
  assert.equal(note().children.length, 1, 'redrawn, not appended to');
});

// ── Export ──────────────────────────────────────────────────────────────────

// The inside of one <template id="..."> of index.html.
function templateHTML(html, id) {
  const m = html.match(new RegExp(`<template id="${id}">([\\s\\S]*?)</template>`));
  assert.ok(m, `index.html has no ${id}`);
  return m[1];
}

// The item, track row and export row templates as the page has them: cloning
// one yields a root element whose [data-f] descendants are fake elements named
// exactly as index.html names them. The root answers only to its own tag name
// and classes, read from index.html, so a selector in items.js that the page
// no longer matches finds nothing here either.
function itemTemplates(html) {
  const tpl = id => {
    const src = templateHTML(html, id);
    const [, tag, attrs] = src.match(/<([a-z]+)([^>]*)>/);
    const classes = ((attrs.match(/class="([^"]*)"/) || [])[1] || '').split(/\s+/);
    const isRoot = sel => sel === tag || (sel[0] === '.' && classes.includes(sel.slice(1)));
    const names = [...src.matchAll(/data-f="([^"]+)"/g)].map(m => m[1]);
    return { content: { cloneNode() {
      const root = fakeEl(tag);
      const refs = names.map(f => Object.assign(fakeEl(), { dataset: { f } }));
      root.querySelectorAll = () => refs;
      return { querySelector: sel => (isRoot(sel) ? root : null) };
    } } };
  };
  return {
    channelItemTpl: tpl('channelItemTpl'),
    trackRowTpl: tpl('trackRowTpl'),
    exportRowTpl: tpl('exportRowTpl'),
    leftoverRowTpl: tpl('leftoverRowTpl'),
  };
}

// exports.js on a fake document that holds the elements it looks up by id, with
// the real export-drawer.mjs, items.js and format.mjs. The api and the confirm
// dialog are fakes the test answers.
function exportsDom({ page = overlayPage() } = {}) {
  const nodes = new Map(), calls = [], messages = [];
  // The page's markup: an id index.html does not declare is an error, and the
  // row template's refs are the data-f names it declares.
  const html = pageHTML();
  const declared = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const node = id => {
    if (!declared.has(id)) throw new Error(`index.html declares no element with id ${id}`);
    if (!nodes.has(id)) nodes.set(id, fakeEl());
    return nodes.get(id);
  };
  const request = name => (...args) => { const d = deferred(); calls.push({ name, args, ...d }); return d.promise; };
  Object.entries(itemTemplates(html)).forEach(([id, tpl]) => nodes.set(id, tpl));
  nodes.set('exportOverlay', page.overlays.exportOverlay);
  // The drawer opens on its close button, which index.html marks with
  // data-autofocus, and not on a control of the form: Enter on the 影像
  // select submits the form, so a second Enter after the one that opened the
  // drawer would start an Export.
  const exportMarkup = html.slice(html.indexOf('id="exportOverlay"'), html.indexOf('</form>', html.indexOf('id="exportForm"')));
  assert.deepEqual([...exportMarkup.matchAll(/<(\w+)\b[^>]*\bdata-autofocus/g)].map(m => m[0].replace(/\s+/g, ' ')),
    ['<button type="button" class="btn btn-icon" data-action="close-export" title="關閉" aria-label="關閉" data-autofocus']);
  assert.ok(exportMarkup.indexOf('data-autofocus') < exportMarkup.indexOf('id="exportForm"'), 'the focused control is outside the form');
  const closeButton = page.focusable(fakeEl('button'), 'exportClose', page.overlays.exportOverlay);
  page.overlays.exportOverlay.safe = closeButton;
  const document = Object.assign(Object.create(page.document), { getElementById: node, createElement: fakeEl });
  const api = {
    preflightExport: request('preflight'), startExport: request('start'),
    cancelExport: request('cancel'), deleteExport: request('delete'),
    exportFileURL: id => `/admin/api/exports/${id}/file`,
  };
  const items = domHarness('items.js', { document, imports: itemsImports, ...syncTimers });
  const list = fakeEl(); // #channelList
  const dialog = { confirmAction: o => dialog.answer(o), answer: async () => true };
  const ctx = domHarness('exports.js', {
    document,
    imports: {
      './api.js': api,
      './items.js': { channelFor: id => (id === 'gone' ? null : named('ChannelInfo', { config: { title: `<b>${id}</b>` } })), renderExportRows: items.renderExportRows, fillError: items.fillError },
      './dialog.js': dialog,
      './export-drawer.mjs': exportDrawer,
      './format.mjs': fmt,
      './overlay.js': page.overlayNs,
    },
  });
  ctx.configure({ message: (...a) => messages.push(a), changed() {} });
  ctx.initExports();
  const change = () => node('exportForm').listeners.change();
  return { ctx, page, items, list, node, calls, messages, change, dialog, closeButton,
    submit: () => node('exportForm').listeners.submit({ preventDefault() {} }) };
}

const rep = (id, kind, extra = {}) => ({ rep_id: id, kind, format: 'fmp4', codec: 'avc1', bytes: 1000, segments: 4,
  periods: ['0'], selectable: true, ...extra });
const answer = (extra = {}) => ({
  eligible: true, overridable: false, reasons: [], options: [rep('v<img src=x>', 'video', { width: 160, height: 90 }), rep('v2', 'video'), rep('a1', 'audio')],
  periods: ['0'], default: { video_rep: 'v<img src=x>', audio_reps: ['a1'], allow_holes: false },
  selection: { video_rep: 'v<img src=x>', audio_reps: ['a1'], allow_holes: false },
  estimated_bytes: 3000, free_bytes: 1 << 30, ...extra,
});

test('a subtitle option (kind text) is listed in neither the video selector nor the audio list', async () => {
  const h = exportsDom();
  h.ctx.openExport('ch');
  const sub = rep('s1', 'text', { format: 'text', selectable: false, problem: { code: 'unsupported_codec' } });
  h.calls[0].resolve(answer({ options: [...answer().options, sub] })); await h.calls[0].promise;
  await new Promise(r => setImmediate(r));
  const ids = list => list.children.map(c => c.value || (c.children && c.children[0] && c.children[0].value));
  assert.equal(h.node('exportVideo').children.length, 2);
  assert.ok(!ids(h.node('exportVideo')).includes('s1'));
  assert.deepEqual(h.node('exportAudio').children.map(r => r.children[0].value), ['a1']);
  assert.equal(h.node('exportSubmit').disabled, false, 'a subtitle option does not make the export ineligible');
});

test('the drawer starts from the default, writes track ids as text, and enables Start', async () => {
  const h = exportsDom();
  h.ctx.openExport('ch');
  assert.equal(h.node('exportTitle').textContent, '<b>ch</b>');
  assert.deepEqual(plain(h.calls[0].args), ['ch', {}], 'the first preflight sends nothing');
  assert.equal(h.node('exportSubmit').disabled, true);
  h.calls[0].resolve(answer()); await h.calls[0].promise;
  await new Promise(r => setImmediate(r));
  const video = h.node('exportVideo');
  assert.deepEqual(video.children.map(o => o.tag), ['option', 'option']);
  assert.equal(video.children[0].textContent, '90p · H.264 · 1000 B · 4 段 · v<img src=x>', 'what the track is first, its id last');
  assert.equal(video.value, 'v<img src=x>');
  const audio = h.node('exportAudio').children[0];
  assert.equal(audio.children[0].checked, true);
  assert.equal(audio.children[0].value, 'a1');
  assert.equal(h.node('exportSubmit').disabled, false);
  assert.match(h.node('exportSize').textContent, /預估最多 2\.9 KiB · 可用空間 1\.0 GiB/);
  assert.equal(h.node('exportPeriodField').hidden, true, 'one period needs no selector');
  assert.equal(h.node('exportProblems').hidden, true);
});

test('the first answer sets the allow-holes box from the default, and later answers leave it to the form', async () => {
  const h = exportsDom();
  h.ctx.openExport('ch');
  h.calls[0].resolve(answer({ default: { video_rep: 'v2', audio_reps: [], allow_holes: true } })); await new Promise(r => setImmediate(r));
  assert.equal(h.node('exportAllowHoles').checked, true);
  assert.equal(h.node('exportVideo').value, 'v2');
  h.node('exportAllowHoles').checked = false; h.change();
  h.calls[1].resolve(answer({ default: { allow_holes: true } })); await new Promise(r => setImmediate(r));
  assert.equal(h.node('exportAllowHoles').checked, false, 'only the first answer is the default');
});

test('a muxed video says it carries audio, and the drawer lists what the file will hold, as text', async () => {
  const h = exportsDom();
  h.ctx.openExport('ch');
  const muxed = rep('m<b>', 'video', { muxed: true, audio_codec: 'mp4a', width: 160, height: 90 });
  h.calls[0].resolve(answer({
    options: [muxed, rep('a1', 'audio')],
    default: { video_rep: 'm<b>', audio_reps: [], allow_holes: false },
    included: [
      { rep_id: 'm<b>', kind: 'video', codec: 'avc1' },
      { rep_id: 'm<b>', kind: 'audio', codec: 'mp4a', language: 'eng', embedded: true },
    ],
  }));
  await h.calls[0].promise;
  await new Promise(r => setImmediate(r));
  assert.match(h.node('exportVideo').children[0].textContent, /影音合封（內嵌音訊 AAC）/);
  const lines = h.node('exportIncluded').children.map(li => li.textContent);
  assert.deepEqual(lines, ['影像：90p · H.264 · m<b>', '音訊（內嵌於 m<b>）：英文 · AAC']);
  assert.equal(h.node('exportIncludedBox').hidden, false);
});

test('a track option says what the track is first and its id last, and leaves out what is unknown', () => {
  const label = o => fmt.repOptionLabel(rep(o.rep_id, o.kind, o));
  assert.equal(label({ rep_id: 'v1080', kind: 'video', codec: 'avc1', height: 1080, width: 1920, bytes: 2 * 1024 ** 3, segments: 1800 }),
    '1080p · H.264 · 2.0 GiB · 1,800 段 · v1080');
  assert.equal(label({ rep_id: 'vh', kind: 'video', codec: 'hvc1', bytes: 1000, segments: 4 }), 'HEVC · 1000 B · 4 段 · vh', 'no height, no quality');
  assert.equal(label({ rep_id: 'vx', kind: 'video', codec: 'zzzz', height: 720, language: 'eng', bytes: 1000, segments: 4 }), '720p · zzzz · 1000 B · 4 段 · vx',
    'an unknown codec stays as written, and a plain video does not name a language');
  assert.equal(label({ rep_id: 've', kind: 'video', codec: 'avc1', height: 720, encrypted: true }), '720p · H.264 · 1000 B · 4 段 · 加密 · ve');
  assert.equal(label({ rep_id: 'a-zh', kind: 'audio', codec: 'mp4a', language: 'zh', bytes: 120 * 1024 ** 2, segments: 1800 }),
    '中文 · AAC · 120 MiB · 1,800 段 · a-zh');
  assert.equal(label({ rep_id: 'a-en', kind: 'audio', codec: 'ec-3', language: 'en', encrypted: true }), '英文 · E-AC-3 · 1000 B · 4 段 · 加密 · a-en');
  assert.equal(label({ rep_id: 'a-x', kind: 'audio', codec: 'opus' }), '未知語言 · Opus · 1000 B · 4 段 · a-x', 'an audio track without a language says so');
  assert.equal(label({ rep_id: 'a-u', kind: 'audio', codec: 'ac-3', language: 'und' }), '未知語言 · AC-3 · 1000 B · 4 段 · a-u');
  assert.equal(label({ rep_id: 'm1', kind: 'video', codec: 'avc1', height: 1080, language: 'zh', muxed: true, audio_codec: 'mp4a', encrypted: true }),
    '1080p · 中文 · H.264 · 1000 B · 4 段 · 影音合封（內嵌音訊 AAC） · 加密 · m1');
  assert.match(label({ rep_id: 'm3', kind: 'video', muxed: true, audio_codec: 'mp4a.40.2' }), /影音合封（內嵌音訊 AAC）/, 'the embedded audio is named like any codec');
  assert.match(label({ rep_id: 'm4', kind: 'video', muxed: true, audio_codec: 'zzzz' }), /影音合封（內嵌音訊 zzzz）/, 'an unknown one stays as written');
  assert.equal(label({ rep_id: 'm2', kind: 'video', codec: 'avc1', height: 1080, language: 'und', muxed: true }),
    '1080p · H.264 · 1000 B · 4 段 · 影音合封（內嵌音訊） · m2', 'a muxed video names its language only when it has one');
  const same = [label({ rep_id: 'a1', kind: 'audio', language: 'zh' }), label({ rep_id: 'a2', kind: 'audio', language: 'zh' })];
  assert.notEqual(same[0], same[1], 'the id at the end tells two alike options apart');
});

test('the drawer names tracks and periods in plain words, with the empty cases and the headings', async () => {
  const h = exportsDom();
  h.ctx.openExport('ch');
  h.calls[0].resolve(answer({ options: [], periods: ['0', '', 'p2'], default: { video_rep: '', audio_reps: [], allow_holes: false },
    selection: { video_rep: '', audio_reps: [], allow_holes: false } }));
  await h.calls[0].promise;
  await new Promise(r => setImmediate(r));
  assert.deepEqual(h.node('exportVideo').children.map(o => o.textContent), ['沒有可匯出的影像軌']);
  assert.equal(h.node('exportAudio').children[0].textContent, '沒有音軌');
  assert.deepEqual(h.node('exportPeriod').children.map(o => o.textContent), ['全部時段（依序接成一個檔案）', '0', '（未命名）', 'p2']);
  assert.equal(h.node('exportPeriodField').hidden, false);
  const html = pageHTML();
  for (const text of ['把選定的軌道重新封裝成一個 MP4，不重新編碼。', '<label for="exportPeriod">時段</label>', '將包含的軌道',
    'MPEG-TS 來源的預檢只看每個時段開頭的片段；時段中途若更換編碼']) {
    assert.ok(html.includes(text), text);
  }
});

test('an audio option never names a quality, and a track of no known kind is a 軌道 in the included list', () => {
  assert.equal(fmt.repOptionLabel(rep('a', 'audio', { height: 720, language: 'en' })), '英文 · H.264 · 1000 B · 4 段 · a');
  assert.equal(fmt.includedText({ rep_id: 'x', kind: 'unknown', codec: 'avc1' }), '軌道：H.264 · x');
  assert.equal(fmt.includedText({ rep_id: 'x', kind: 'video', codec: 'avc1' }), '影像：H.264 · x', 'no option to read a height from');
});

test('a track the file will hold is named the way its option is', () => {
  const options = [rep('v1080', 'video', { height: 1080 }), rep('v720', 'video', { height: 720 }), rep('vh', 'video'),
    rep('a-zh', 'audio', { height: 480, codec: 'mp4a', language: 'zh' })];
  const line = t => fmt.includedText(t, options);
  assert.equal(line({ rep_id: 'v1080', kind: 'video', codec: 'avc1' }), '影像：1080p · H.264 · v1080');
  assert.equal(line({ rep_id: 'v720', kind: 'video', codec: 'hvc1', language: 'en' }), '影像：720p · HEVC · v720',
    'the quality is its own option\'s, and a video names no language');
  assert.equal(line({ rep_id: 'vh', kind: 'video', codec: 'zzzz' }), '影像：zzzz · vh', 'no height, no quality; an unknown codec stays as written');
  assert.equal(line({ rep_id: 'a-zh', kind: 'audio', codec: 'mp4a.40.2', language: 'zh' }), '音訊：中文 · AAC · a-zh', 'an audio track never names a quality');
  assert.equal(line({ rep_id: 'a-x', kind: 'audio', codec: 'ec-3' }), '音訊：未知語言 · E-AC-3 · a-x');
  assert.equal(line({ rep_id: 'v1080', kind: 'audio', codec: 'mp4a', language: 'eng', embedded: true }), '音訊（內嵌於 v1080）：英文 · AAC',
    'the audio inside a muxed video says which video, once');
  assert.equal(line({ rep_id: 'v1080', kind: 'audio', embedded: true }), '音訊（內嵌於 v1080）：未知語言');
});

test('the drawer reads a video line\'s quality from the preflight\'s options', async () => {
  const h = exportsDom();
  h.ctx.openExport('ch');
  h.calls[0].resolve(answer({
    options: [rep('v1', 'video', { height: 1080 }), rep('a1', 'audio', { codec: 'mp4a', language: 'zh' })],
    default: { video_rep: 'v1', audio_reps: ['a1'], allow_holes: false },
    selection: { video_rep: 'v1', audio_reps: ['a1'], allow_holes: false },
    included: [{ rep_id: 'v1', kind: 'video', codec: 'avc1' }, { rep_id: 'a1', kind: 'audio', codec: 'mp4a', language: 'zh' }],
  }));
  await h.calls[0].promise;
  await new Promise(r => setImmediate(r));
  assert.deepEqual(h.node('exportIncluded').children.map(li => li.textContent), ['影像：1080p · H.264 · v1', '音訊：中文 · AAC · a1']);
});

test('the codec, quality and language names follow a table', async () => {
  const names = await import('./static/admin/js/track-names.mjs');
  for (const [raw, name] of [['avc1', 'H.264'], ['avc1.640028', 'H.264'], ['hvc1', 'HEVC'], ['hev1', 'HEVC'], ['av01', 'AV1'], ['vp09', 'VP9'],
    ['mp4a', 'AAC'], ['mp4a.40.2', 'AAC'], ['ac-3', 'AC-3'], ['ec-3', 'E-AC-3'], ['opus', 'Opus'], ['AVC1', 'H.264'],
    ['h264', 'h264'], ['zzzz', 'zzzz'], ['', ''], [undefined, '']]) {
    assert.equal(names.codecName(raw), name, `codec ${raw}`);
  }
  for (const [h, name] of [[1080, '1080p'], [720, '720p'], [0, ''], [undefined, '']]) assert.equal(names.qualityName(h), name, `height ${h}`);
  for (const [tag, name] of [['zh', '中文'], ['en', '英文'], ['', '未知語言'], [undefined, '未知語言'], ['und', '未知語言'], ['123', '123']]) {
    assert.equal(names.languageName(tag), name, `language ${tag}`);
  }
});

test('the admin page names a language and a quality as the player does', async () => {
  const names = await import('./static/admin/js/track-names.mjs');
  const { audioNames } = await import('./static/player/tracks.mjs');
  const { createQuality } = await import('./static/player/quality.mjs');
  const tags = ['zh', 'zh-TW', 'zh-Hant', 'zh_HANT', 'en', 'en-US', 'ja', 'fr', 'eng', 'zho', 'jpn', 'und', 'UND', '', undefined, null, ' ', 'qaa', 'xx', 'x-nonsense', 'zz-ZZ', '123', 'xx-zz-nonsense'];
  for (const tag of tags) {
    assert.equal(names.languageName(tag), audioNames([{ language: tag }])[0], `language ${JSON.stringify(tag)}`);
  }
  for (const height of [2160, 1080, 720, 90, 0, undefined]) {
    const player = { getVariantTracks: () => [{ height, active: true }], configure() {}, selectVariantTrack() {} };
    const quality = createQuality({ player, storage: null, key: 'k' });
    quality.loaded(true);
    const offered = quality.view().items.slice(1).map(i => i.label);
    assert.deepEqual(offered, names.qualityName(height) ? [names.qualityName(height)] : [], `height ${height}`);
  }
});

// The drawer state machine on a form the test edits: rig.selection is what the
// form describes, states every render the drawer asked for.
const tick = () => new Promise(r => setImmediate(r));
function drawerRig() {
  const calls = [], states = [], notices = [], changes = [];
  const request = name => (...args) => { const d = deferred(); calls.push({ name, args, ...d }); return d.promise; };
  const rig = { selection: { video_rep: 'v<img src=x>', audio_reps: ['a1'], period_id: '', allow_holes: false } };
  const drawer = exportDrawer.createExportDrawer({
    api: { preflight: request('preflight'), start: request('start') },
    readSelection: () => rig.selection,
    render: state => states.push(state),
    notify: (...args) => notices.push(args),
    changed: () => changes.push(1),
  });
  return Object.assign(rig, { drawer, calls, states, notices, changes, last: () => states[states.length - 1] });
}

test('preflight is single-flight: changes made meanwhile cost one more request, with the latest form', async () => {
  const h = drawerRig();
  h.drawer.open('ch');
  h.calls[0].resolve(answer()); await tick();
  h.drawer.formChanged();
  assert.equal(h.calls.length, 2);
  assert.equal(h.last().canSubmit, false, 'no Start while the answer is out');
  h.selection = { ...h.selection, video_rep: 'v2' }; h.drawer.formChanged(); h.drawer.formChanged();
  assert.equal(h.calls.length, 2, 'no request piles up');
  h.calls[1].resolve(answer({ reasons: [{ code: 'holes' }], eligible: false })); await tick();
  assert.equal(h.calls.length, 3);
  assert.equal(plain(h.calls[2].args[1]).video_rep, 'v2');
  assert.deepEqual(h.last().answer.reasons, [], 'the answer to a form that no longer exists is not drawn');
  h.calls[2].resolve(answer({ reasons: [{ code: 'codec_params_differ', detail: 'x', rep_id: 'v2' }], eligible: false }));
  await tick();
  assert.deepEqual(plain(fmt.reasonText(h.last().answer.reasons[0])),
    { text: '各時段的編碼參數不同，無法接成一個檔案，可以改選單一時段（軌道 v2）', detail: 'x' });
  assert.equal(h.last().canSubmit, false);
});

test('an answer for a closed drawer is dropped', async () => {
  const h = drawerRig();
  h.drawer.open('ch'); h.drawer.close();
  const drawn = h.states.length;
  h.calls[0].resolve(answer()); await tick();
  assert.equal(h.states.length, drawn, 'nothing is drawn after the drawer closed');
  assert.equal(h.last().answer, null);
  assert.equal(h.last().open, false);
});

test('an answer for a drawer that was reopened for another channel is dropped', async () => {
  const h = drawerRig();
  h.drawer.open('a');
  h.drawer.open('b');
  assert.deepEqual(h.calls.map(c => c.args[0]), ['a', 'b']);
  h.calls[0].resolve(answer()); await tick();
  assert.equal(h.last().answer, null, 'the answer about a does not land on b');
  assert.equal(h.last().checking, true, 'b is still waiting for its own');
  h.calls[1].resolve(answer({ options: [rep('b1', 'video')], default: { video_rep: 'b1' } })); await tick();
  assert.equal(h.last().answer.options[0].rep_id, 'b1');
});

test('the first preflight sends nothing, and an answer decides how the controls are built', async () => {
  const h = drawerRig();
  h.drawer.open('ch');
  assert.deepEqual(plain(h.calls[0].args), ['ch', {}], 'the server picks its default selection');
  assert.equal(h.last().loading, true);
  h.calls[0].resolve(answer()); await tick();
  const first = h.states.filter(s => s.build);
  assert.equal(first.length, 1, 'the controls are built once for the first answer');
  assert.equal(first[0].build.initial, true);
  assert.equal(first[0].build.selection.video_rep, 'v<img src=x>', 'from the default selection');
  assert.equal(h.last().build, null);

  h.drawer.formChanged();
  assert.deepEqual(plain(h.calls[1].args[1]), plain(h.selection), 'later requests carry the form');
  h.calls[1].resolve(answer()); await tick();
  assert.equal(h.states.filter(s => s.build).length, 1, 'the same options leave the controls alone');
  h.drawer.formChanged();
  h.selection = { ...h.selection, video_rep: 'v2' };
  h.calls[2].resolve(answer({ options: [rep('v2', 'video'), rep('a1', 'audio')] })); await tick();
  const rebuilt = h.states.filter(s => s.build);
  assert.equal(rebuilt.length, 2, 'other options rebuild them');
  assert.deepEqual(plain(rebuilt[1].build), { selection: plain(h.selection), initial: false }, 'keeping what the form says');
});

test('Start needs a go, a video, and no request in flight', async () => {
  const h = drawerRig();
  h.drawer.open('ch');
  assert.equal(h.last().canSubmit, false);
  h.calls[0].resolve(answer({ eligible: false })); await tick();
  assert.equal(h.last().canSubmit, false, 'the answer says no');
  h.drawer.submit();
  assert.equal(h.calls.length, 1, 'and a submit without a go sends nothing');
  h.drawer.formChanged();
  h.calls[1].resolve(answer()); await tick();
  assert.equal(h.last().canSubmit, true);
  h.selection = { ...h.selection, video_rep: '' };
  h.drawer.formChanged();
  h.calls[2].resolve(answer()); await tick();
  assert.equal(h.last().canSubmit, false, 'no video chosen');
});

test('a refused start says why in the drawer, and the re-check that follows keeps it', async () => {
  const h = drawerRig();
  h.drawer.open('ch');
  h.calls[0].resolve(answer()); await tick();
  h.drawer.submit();
  assert.equal(h.last().submitting, true);
  assert.equal(h.last().canSubmit, false);
  h.calls[1].reject(Object.assign(new Error('export refused: not enough free space'), { status: 507 })); await tick();
  assert.deepEqual(plain(h.last().error), { text: '磁碟空間不足，無法開始匯出。', source: 'start', detail: '' });
  assert.equal(h.last().open, true);
  assert.equal(h.calls[2].name, 'preflight');
  assert.equal(h.last().canSubmit, false);
  assert.equal(h.notices.length, 0, 'nothing goes to the toast behind the drawer');

  // The re-check succeeds. It used to clear every error, so the refusal
  // vanished before anyone read it.
  h.calls[2].resolve(answer()); await tick();
  assert.equal(h.last().error.text, '磁碟空間不足，無法開始匯出。', 'the re-check does not wipe the refusal');

  // The next attempt starts clean.
  h.drawer.submit();
  assert.equal(h.last().error, null);
});

test('a refused start that lands after the drawer closed goes to the toast', async () => {
  const h = drawerRig();
  h.drawer.open('ch');
  h.calls[0].resolve(answer()); await tick();
  h.drawer.submit();
  h.drawer.close();
  h.calls[1].reject(Object.assign(new Error('export refused: the selection changed'), { status: 409 })); await tick();
  assert.deepEqual(plain(h.notices), [['無法開始匯出：可以匯出的內容已經改變，請看重新檢查的結果。', 'err', { detail: '' }]]);
  assert.equal(h.calls.length, 2, 'and no re-check is sent for a drawer nobody sees');
  assert.equal(h.last().error, null);
});

test('a failed preflight shows its error, and the next answer clears it', async () => {
  const h = drawerRig();
  h.drawer.open('ch');
  h.calls[0].reject(new Error('boom')); await tick();
  assert.equal(h.last().error.source, 'preflight');
  assert.match(h.last().error.text, /^無法檢查可以匯出的內容/);
  assert.equal(h.last().checking, false);
  h.drawer.formChanged();
  h.calls[1].resolve(answer()); await tick();
  assert.equal(h.last().error, null);
});

test('holes offer 仍要匯出 only when overridable, and the box stays once ticked', async () => {
  const h = exportsDom();
  const holes = [{ rep_id: 'v2', period_id: '0', count: 3, ranges: [{ from: 3, to: 4 }, { from: 9, to: 9 }] }];
  h.ctx.openExport('ch');
  h.calls[0].resolve(answer({ eligible: false, overridable: true, reasons: [{ code: 'holes' }], holes }));
  await new Promise(r => setImmediate(r));
  assert.equal(h.node('exportAllowHolesRow').hidden, false);
  assert.equal(h.node('exportSubmit').disabled, true);
  assert.match(h.node('exportHoles').children[0].textContent, /軌道 v2，時段 0：缺 3 段（#3–4、#9）/);

  h.node('exportAllowHoles').checked = true; h.change();
  assert.equal(plain(h.calls[1].args[1]).allow_holes, true);
  h.calls[1].resolve(answer({ eligible: true, overridable: false, reasons: [], holes }));
  await new Promise(r => setImmediate(r));
  assert.equal(h.node('exportAllowHolesRow').hidden, false, 'allowed holes are still holes');
  assert.equal(h.node('exportSubmit').disabled, false);

  h.submit();
  assert.equal(h.calls[2].name, 'start');
  assert.equal(plain(h.calls[2].args[1]).allow_holes, true);
  h.submit();
  assert.equal(h.calls.length, 3, 'a second submit is ignored while one is out');
  h.calls[2].resolve({ id: 'e1' }); await new Promise(r => setImmediate(r));
  assert.equal(h.node('exportOverlay').classList.contains('open'), false);

  const ok = exportsDom();
  ok.ctx.openExport('ch');
  ok.calls[0].resolve(answer({ overridable: false })); await new Promise(r => setImmediate(r));
  assert.equal(ok.node('exportAllowHolesRow').hidden, true);
});

test('the drawer draws its state: overlay, loading, error and Start', async () => {
  const h = exportsDom();
  h.ctx.openExport('ch');
  assert.equal(h.node('exportOverlay').classList.contains('open'), true);
  assert.equal(h.node('exportLoading').hidden, false);
  h.calls[0].reject(new Error('boom')); await new Promise(r => setImmediate(r));
  assert.equal(h.node('exportError').hidden, false);
  assert.match(h.node('exportError').textContent, /^無法檢查可以匯出的內容/);
  assert.equal(h.node('exportLoading').hidden, true);
  assert.equal(h.node('exportSubmit').disabled, true);

  h.change();
  h.calls[1].resolve(answer()); await new Promise(r => setImmediate(r));
  assert.equal(h.node('exportError').hidden, true, 'an answer clears a preflight error');
  assert.equal(h.node('exportSubmit').disabled, false);

  h.submit();
  h.calls[2].reject(Object.assign(new Error('export refused: not enough free space'), { status: 507 })); await new Promise(r => setImmediate(r));
  assert.equal(h.node('exportError').textContent, '磁碟空間不足，無法開始匯出。');
  assert.equal(h.node('exportError').hidden, false);
  assert.equal(h.node('exportOverlay').classList.contains('open'), true);
  assert.equal(h.messages.length, 0, 'nothing goes to the toast behind the drawer');
  h.page.click(h.node('exportOverlay'));
  assert.equal(h.node('exportOverlay').classList.contains('open'), false, 'a click on the backdrop closes it');
});

test('why an Export cannot start: each reason with the server words on a second line, an option with its sentence only', async () => {
  const h = exportsDom();
  h.ctx.openExport('ch');
  h.calls[0].resolve(answer({
    eligible: false,
    options: [rep('v1', 'video', { selectable: false, problem: { code: 'unsupported_codec', detail: 'hev1' } }), rep('a1', 'audio')],
    reasons: [
      { code: 'holes', rep_id: 'v1', period_id: '0', detail: '3 segments missing' },
      { code: 'disk_insufficient' },
    ],
  }));
  await new Promise(r => setImmediate(r));
  assert.deepEqual(h.node('exportReasons').children.map(li => [li.textContent, ...li.children.map(c => c.textContent)]), [
    ['所選軌道缺少片段，可以勾選「仍要匯出」略過（軌道 v1、時段 0）', '技術細節：3 segments missing'],
    ['磁碟可用空間不足，請先刪除不需要的匯出檔或資料'],
  ]);
  assert.match(h.node('exportVideo').children[0].textContent, / — 不支援的編碼$/, 'a one-line option has no room for the server words');
});

test('the reason of a reason: sentence and place on the main line, server words on their own', () => {
  assert.deepEqual(plain(fmt.reasonText({ code: 'holes', rep_id: 'v1', period_id: '0', detail: 'd' })),
    { text: '所選軌道缺少片段，可以勾選「仍要匯出」略過（軌道 v1、時段 0）', detail: 'd' });
  assert.deepEqual(plain(fmt.reasonText({ code: 'not_vod', period_id: '2' })),
    { text: '頻道還不是 VOD，要先轉成 VOD 才能匯出（時段 2）', detail: '' });
  assert.deepEqual(plain(fmt.reasonText({ code: 'brand_new', detail: 'd' })), { text: 'brand_new', detail: 'd' });
});

test('why an Export produced no file: the sentence, or the reasons joined, then the server words', () => {
  const text = err => plain(fmt.exportErrorText(err));
  assert.deepEqual(text({ code: 'disk_full' }), { text: '磁碟已滿，請釋出空間後重新匯出', detail: '' });
  assert.deepEqual(text({ code: 'io_error', detail: 'EIO' }), { text: '讀寫磁碟時發生錯誤，請檢查磁碟後重新匯出', detail: 'EIO' });
  assert.deepEqual(text({ code: 'holes', reasons: [
    { code: 'holes', rep_id: 'v1', detail: 'x' },
    { code: 'missing_key', detail: 'y' },
    { code: 'not_vod' },
  ] }), {
    text: '所選軌道缺少片段，可以勾選「仍要匯出」略過（軌道 v1）；缺少解密金鑰，請先在頻道的「解密金鑰」新增；頻道還不是 VOD，要先轉成 VOD 才能匯出',
    detail: 'x；y',
  });
  assert.deepEqual(text({ code: 'holes', detail: 'ignored', reasons: [{ code: 'not_vod' }] }),
    { text: '頻道還不是 VOD，要先轉成 VOD 才能匯出', detail: '' }, 'with reasons, their words stand for the failure\'s own');
  assert.deepEqual(text({ code: 'brand_new', detail: 'd' }), { text: '未知錯誤（brand_new）', detail: 'd' });
  assert.deepEqual(text({ detail: 'd' }), { text: '失敗', detail: 'd' });
  assert.deepEqual(text(null), { text: '', detail: '' });
});

const job = (id, state, extra = {}) => ({ id, channel_id: 'ch', state, filename: `<img src=x ${id}>.mp4`, estimated_bytes: 5000,
  size_bytes: 4096, created_at: '2026-11-01T10:00:00Z', ...extra });

// A channel the item list can draw: a running VOD channel offering Export.
const vodChannel = (extra = {}) => ({ config: { title: 'T' }, status: { running: true, mode: 'vod', actions: ['export'], ...extra } });

test('Export lists: per-item rows, orphan list, buttons by state, all text', async () => {
  const h = exportsDom();
  const data = { ch: vodChannel() };
  const draw = exports => {
    h.items.renderItems(h.list, plain(data), exports && plain(exports));
    h.ctx.renderExports(exports && plain(exports), data);
  };
  const jobs = [
    job('e3', 'running', { progress: { done_bytes: 1024, total_bytes: 4096 } }),
    job('e2', 'failed', { error: { code: 'disk_full', detail: '<script>' } }),
    job('e1', 'completed'),
    job('o1', 'completed', { channel_id: 'gone' }),
  ];
  draw(jobs);
  const item = h.list.children.find(c => c.dataset.channelId === 'ch');
  const ref = name => item.querySelectorAll().find(r => r.dataset.f === name);
  const box = ref('exportsBox'), summary = ref('exportsSummary'), ul = ref('exportsList');
  let asked = null;
  h.dialog.answer = async o => { asked = o; return false; };
  await h.ctx.deleteExport('e1');
  assert.match(asked.body.join(''), /<img src=x e1>\.mp4/, 'a delete button finds its Export by id');
  // A stop button finds its Export's state by id too: a running one asks, with its file name.
  asked = null;
  await h.ctx.cancelExport('e3');
  assert.equal(asked.title, '中止匯出？');
  assert.match(asked.body.join(''), /<img src=x e3>\.mp4/);
  assert.equal(h.calls.filter(c => c.name === 'cancel').length, 0, 'declining stops nothing');
  assert.equal(box.hidden, false);
  assert.equal(summary.textContent, '匯出檔案（3）');
  const rows = ul.children.map(li => Object.fromEntries(li.querySelectorAll().map(r => [r.dataset.f, r])));
  assert.equal(rows.length, 3);
  assert.equal(rows[0].name.textContent, '<img src=x e3>.mp4');
  assert.equal(rows[0].cancel.hidden, false); assert.equal(rows[0].del.hidden, true); assert.equal(rows[0].download.hidden, true);
  assert.equal(rows[0].size.textContent, '1.0 KiB / 4.0 KiB');
  assert.equal(rows[1].error.hidden, false);
  assert.deepEqual(noteLines(rows[1].error), [['磁碟已滿，請釋出空間後重新匯出', '技術細節：<script>']], 'the sentence, then the server words below it');
  assert.equal(rows[1].del.hidden, false); assert.equal(rows[1].cancel.hidden, true);
  assert.equal(rows[2].download.hidden, false);
  assert.equal(rows[2].download.attrs.href, '/admin/api/exports/e1/file');
  assert.equal(rows[2].del.dataset.exportId, 'e1');
  assert.equal(h.node('orphanExports').hidden, false);
  assert.equal(h.node('orphanExportList').children.length, 1);
  // Only the page-level list names the channel: an item's rows are already in it.
  const channelOf = li => li.querySelectorAll().find(r => r.dataset.f === 'channel');
  assert.equal(channelOf(h.node('orphanExportList').children[0]).hidden, false);
  assert.equal(rows[0].channel.hidden, true);

  // The running one finishes, one row goes, and the same <li> is reused.
  const li = ul.children[0];
  draw([job('e3', 'completed', { size_bytes: 8192 }), job('e1', 'completed')]);
  assert.equal(ul.children.length, 2);
  assert.equal(ul.children[0], li);
  assert.equal(h.node('orphanExports').hidden, true);

  draw(null);
  assert.equal(ul.children.length, 2, 'a failed fetch changes nothing');
  draw([]);
  assert.equal(box.hidden, true);
});

test('renderItems draws an item on the real templates, Exports rows included', () => {
  const html = pageHTML();
  const nodes = itemTemplates(html);
  const document = { getElementById: id => nodes[id] || null, createElement: fakeEl };
  const items = domHarness('items.js', { document, imports: itemsImports, ...syncTimers });
  const list = fakeEl();
  const track = { period_id: '0', as_id: '1', rep_id: 'v1', media_type: 'video', published: 5, committed: 4, expired: 1, max_seg_no: 9 };
  const data = {
    vod: vodChannel({ tracks: [track] }),
    live: { config: { title: 'L' }, status: { running: true, mode: 'live' } },
  };
  const exports = [job('e2', 'running', { channel_id: 'vod' }), job('e1', 'completed', { channel_id: 'vod' })];
  const draw = e => items.renderItems(list, plain(data), e && plain(e));
  const itemOf = id => list.children.find(c => c.dataset.channelId === id);
  const refOf = (id, name) => itemOf(id).querySelectorAll().find(r => r.dataset.f === name);
  const names = id => refOf(id, 'exportsList').children.map(li => li.querySelectorAll().find(r => r.dataset.f === 'name').textContent);

  // 1. Each item shows its own Exports, and its root carries what itemView says.
  draw(exports);
  assert.equal(refOf('vod', 'exportsBox').hidden, false);
  assert.equal(refOf('vod', 'exportsSummary').textContent, '匯出檔案（2）');
  assert.deepEqual(names('vod'), ['<img src=x e2>.mp4', '<img src=x e1>.mp4']);
  for (const li of refOf('vod', 'exportsList').children) {
    assert.equal(li.querySelectorAll().find(r => r.dataset.f === 'channel').hidden, true, 'an Export row inside an item does not name its channel');
  }
  assert.equal(refOf('vod', 'tracksTable').children.length, 1);
  assert.equal(refOf('live', 'exportsBox').hidden, true);
  assert.equal(refOf('live', 'exportsList').children.length, 0);
  for (const id of ['vod', 'live']) {
    assert.equal(itemOf(id).dataset.group, itemView(id, data[id].config, data[id].status).root.group, `${id} dataset.group`);
  }
  assert.equal(itemOf('vod').dataset.group, 'healthy');
  // The filter goes by the rest of what itemView says.
  for (const [part, hidden] of [[{ chip: 'vod' }, [false, true]], [{ chip: 'live' }, [true, false]], [{ chip: 'degraded' }, [true, true]],
    [{ chip: 'all', query: 'l' }, [true, false]], [{ query: '' }, [false, false]]]) {
    items.filterBy(part);
    assert.deepEqual([itemOf('vod').hidden, itemOf('live').hidden], hidden, JSON.stringify(part));
  }

  // 2. A failed fetch (null) leaves every list and box as it is.
  const rows = refOf('vod', 'exportsList').children.slice();
  draw(null);
  assert.deepEqual(refOf('vod', 'exportsList').children, rows);
  assert.equal(refOf('vod', 'exportsBox').hidden, false);
  assert.equal(refOf('vod', 'exportsSummary').textContent, '匯出檔案（2）');
  assert.equal(refOf('live', 'exportsBox').hidden, true);

  // 4. An Export finishing keeps its <li>.
  draw([job('e2', 'completed', { channel_id: 'vod' }), exports[1]]);
  assert.deepEqual(refOf('vod', 'exportsList').children, rows);

  // 3. An empty list hides the box and clears the rows.
  draw([]);
  assert.equal(refOf('vod', 'exportsBox').hidden, true);
  assert.equal(refOf('vod', 'exportsList').children.length, 0);
});

test('an Export of a channel that left the list opens nothing and says so', () => {
  const h = exportsDom();
  h.ctx.openExport('gone');
  assert.deepEqual(plain(h.messages), [['找不到這個頻道，請重新載入頁面。', 'err']]);
  assert.deepEqual([h.calls.length, h.page.openIds()], [0, []]);
});

test('deleting an Export asks first and cancel/delete report the server message', async () => {
  const calls = [], messages = [];
  let asked = null, agree = false;
  const request = name => (...args) => { const d = deferred(); calls.push({ name, args, ...d }); return d.promise; };
  const actions = exportDrawer.exportActions({
    api: { cancel: request('cancel'), remove: request('delete') },
    confirm: async o => { asked = o; return agree; },
    notify: (...a) => messages.push(a),
    changed() {},
  });
  await actions.remove('e1', job('e1', 'completed'));
  assert.match(asked.body.join(''), /<img src=x e1>\.mp4/);
  assert.equal(asked.destructive, true, 'deleting a file is shown as destructive');
  assert.equal(calls.length, 0, 'declining sends nothing');
  agree = true;
  const del = actions.remove('e1', job('e1', 'completed'));
  await new Promise(r => setImmediate(r)); // the request follows the awaited answer
  calls[0].reject(new Error('export is still running')); await del;
  assert.deepEqual(plain(messages.pop()), ['無法刪除匯出檔。', 'err', { detail: 'export is still running' }],
    'what failed in Chinese; the untranslated server words go on their own line');
  const cancel = actions.cancel('e1');
  assert.equal(calls[1].name, 'cancel');
  calls[1].resolve({}); await cancel;
  assert.deepEqual(plain(messages.pop()), ['已要求中止匯出', 'ok']);
  const refused = actions.cancel('e1');
  calls[2].reject(Object.assign(new Error('export is not active'), { code: 'export_not_active', status: 409 })); await refused;
  assert.deepEqual(plain(messages.pop()), ['無法中止匯出：這個匯出已經結束，不需要中止。', 'err', { detail: '' }]);
});

test('stopping a running Export asks first, and a queued one stops at once', async () => {
  const calls = [], messages = [], asked = [];
  let agree = false;
  const actions = exportDrawer.exportActions({
    api: { cancel: id => { calls.push(id); return Promise.resolve({}); }, remove: async () => ({}) },
    confirm: async o => { asked.push(o); return agree; },
    notify: (...a) => messages.push(a),
    changed() {},
  });
  await actions.cancel('e1', job('e1', 'running'));
  assert.deepEqual(plain(asked), [{
    title: '中止匯出？',
    body: ['「<img src=x e1>.mp4」已寫入的部分會刪除，要再匯出得從頭開始。'],
    confirmLabel: '中止匯出',
    destructive: true,
  }]);
  assert.deepEqual(calls, [], 'declining the dialog stops nothing');
  assert.deepEqual(messages, [], 'and says nothing');

  agree = true;
  await actions.cancel('e1', job('e1', 'running'));
  assert.deepEqual(calls, ['e1']);
  assert.deepEqual(plain(messages.pop()), ['已要求中止匯出', 'ok']);

  asked.length = 0;
  await actions.cancel('e2', job('e2', 'queued'));
  assert.deepEqual(asked, [], 'a queued Export has written nothing: no question');
  assert.deepEqual(calls, ['e1', 'e2']);
  assert.deepEqual([fmt.exportStateLabel('canceled'), fmt.exportLine({ state: 'canceled' })], ['已中止', '匯出已中止'],
    'a stopped Export reads as stopped, not as a dialog that was cancelled');
});

test('Exports are grouped by their channel, and a row shows only what its state allows', () => {
  const { groupExports, exportRowView } = exportDrawer;
  const list = [job('e3', 'running'), job('o1', 'completed', { channel_id: 'gone' }), job('e1', 'completed')];
  const { byChannel, orphans } = groupExports(list, { ch: {} });
  assert.deepEqual([...byChannel.keys()], ['ch']);
  assert.deepEqual(byChannel.get('ch').map(j => j.id), ['e3', 'e1']);
  assert.deepEqual(orphans.map(j => j.id), ['o1']);

  const running = exportRowView(job('e3', 'running', { progress: { done_bytes: 1024, total_bytes: 4096 } }), false).refs;
  assert.deepEqual([running.cancel.hidden, running.del.hidden, running.download.hidden], [false, true, true]);
  assert.equal(running.size.text, '1.0 KiB / 4.0 KiB');
  assert.equal(running.channel.hidden, true, 'inside its own item the row names no channel');
  assert.equal(running.state.cls, 'tag ingesting');
  const done = exportRowView(job('e1', 'completed'), true).refs;
  assert.deepEqual([done.cancel.hidden, done.del.hidden, done.download.hidden], [true, false, false]);
  assert.deepEqual([done.channel.hidden, done.channel.text], [false, 'ch']);
  assert.equal(done.size.text, '4.0 KiB');
  assert.equal(done.name.attrs.title, '<img src=x e1>.mp4');
  const failed = exportRowView(job('e2', 'failed', { error: { code: 'disk_full', detail: '<script>' } }), false).refs;
  assert.deepEqual([failed.error.hidden, plain(failed.error.entries)], [false, [{ text: '磁碟已滿，請釋出空間後重新匯出', details: ['<script>'] }]]);
  assert.equal(failed.state.cls, 'tag failed');
  assert.equal(exportRowView(job('e4', 'queued'), false).refs.size.text, '預估最多 4.9 KiB');
  assert.equal(exportRowView(job('e4', 'queued'), false).refs.error.hidden, true);
});

test('the size line is marked over exactly when the server refuses for disk space', () => {
  const { sizeView } = exportDrawer;
  assert.equal(sizeView(null), null);
  const MiB = 1 << 20;
  // Under the free space, but short of the server's margin: refused, so marked.
  const short = sizeView({ estimated_bytes: 100 * MiB, free_bytes: 120 * MiB,
    reasons: [{ code: 'disk_insufficient', detail: 'x' }] });
  assert.equal(short.over, true);
  assert.equal(short.text, '預估最多 100 MiB · 可用空間 120 MiB');
  // Over the free space but not refused for it (no such reason): not marked.
  assert.equal(sizeView({ estimated_bytes: 200 * MiB, free_bytes: 120 * MiB, reasons: [] }).over, false);
  assert.equal(sizeView({ estimated_bytes: MiB, free_bytes: 0 }).text, '預估最多 1.0 MiB · 可用空間未知');
});

test('the item shows Export only for a running VOD channel, and its progress as text', () => {
  const exports = refs => !refs.detailPrimaryBtn.hidden && refs.detailPrimaryBtn.attrs['data-action'] === 'export';
  assert.equal(exports(view({ running: true, mode: 'vod', actions: ['export'] })), true);
  assert.equal(exports(view({ running: true, mode: 'live', actions: ['restart'] })), false);
  assert.equal(exports(view({ running: false, mode: 'vod', actions: ['restart'] })), false);
  assert.equal(view({ running: true, mode: 'vod', actions: ['export'] }).exportBox.hidden, true);

  const running = view({ running: true, mode: 'vod', export: { state: 'running', progress: { done_bytes: 25, total_bytes: 100 } } });
  assert.equal(running.exportBox.hidden, false);
  assert.equal(running.exportLine.text, '匯出中 25% · 25 B / 100 B');
  assert.equal(running.exportBar.hidden, false);
  assert.equal(running.exportBar.attrs.value, '25');
  const queued = view({ running: true, mode: 'vod', export: { state: 'queued' } });
  assert.equal(queued.exportLine.text, '匯出排隊中');
  assert.equal(queued.exportBar.hidden, true);
  const failed = view({ running: true, mode: 'vod', export: { state: 'failed', error: { code: 'x', detail: '<img src=x>' } } });
  assert.equal(failed.exportLine.text, '匯出失敗：未知錯誤（x）', 'the detail line leaves the server words to the row');
  assert.equal(view({ running: true, mode: 'vod', export: { state: 'completed', size_bytes: 2048 } }).exportLine.text, '匯出完成 · 2.0 KiB');
});

test("a row's tag names its state in the filter pills' words", () => {
  const html = pageHTML();
  const pill = name => html.match(new RegExp(`data-filter="${name}"[^>]*>(?:<span>)?([^<]+?)(?:</span>)? <span class="n"`))[1];
  const tag = status => view(status).modeBadge.text;
  const err = { source_error: { stage: 's', message: 'm' } };
  assert.equal(tag({ running: true, mode: 'live' }), pill('live'));
  assert.equal(tag({ running: true, mode: 'static_ingesting' }), pill('ingesting'));
  assert.equal(tag({ running: true, mode: 'vod' }), pill('vod'));
  // The tag names what is wrong with this one channel; its pill carries the
  // name of the group it selects.
  assert.equal(tag({ running: true, mode: 'live', progress: err }), '異常');
  assert.equal(pill('degraded'), '需要處理');
  assert.equal(tag({ running: false, stopped: false }), pill('stopped'));
  // A channel an operator stopped is not running either: it sits under the
  // same pill, and its tag says why.
  assert.equal(tag({ running: false, stopped: true }), '已停止');
  // Two states have no pill of their own.
  assert.equal(tag({ running: true, mode: 'transitioning' }), '轉成 VOD 中');
  assert.equal(tag({ running: true, mode: 'vod_failed' }), '轉成 VOD 失敗');
});

test('a source URL splits into a part that may be cut short and the file name that may not', () => {
  const cases = [
    ['https://cdn.example.com/live/news-hd/manifest.mpd', 'cdn.example.com/live/news-hd', '/manifest.mpd'],
    ['http://10.0.0.5:8080/master.m3u8', '10.0.0.5:8080', '/master.m3u8'],
    // The query is not shown, and a slash inside it is not a path separator.
    ['https://a.example/x/y.mpd?token=abc/def#t', 'a.example/x', '/y.mpd'],
    ['https://a.example?x=1/2', 'a.example', ''],
    ['https://a.example/dir/', 'a.example/dir/', ''],
    ['https://a.example', 'a.example', ''],
    ['not a url', 'not a url', ''],
    ['', '', ''],
  ];
  for (const [url, head, tail] of cases) assert.deepEqual(fmt.splitURL(url), { head, tail }, url);
});

test('the detail shows the source without its scheme and keeps the whole URL as its tooltip', () => {
  const url = 'https://cdn.example.com/live/a.mpd?t=1';
  const refs = itemView('c', { source_url: url }, { running: true, mode: 'live' }).refs;
  assert.equal(refs.urlHead.text, 'cdn.example.com/live');
  assert.equal(refs.urlTail.text, '/a.mpd');
  assert.equal(refs.url.attrs.title, url);
  const none = itemView('c', {}, { running: true, mode: 'live' }).refs;
  assert.deepEqual([none.urlHead.text, none.urlTail.text, none.url.attrs.title], ['', '', '']);
});

test('each state shows at most one headline action, a remedy in the row and solid, a choice in the detail, and keeps every other action in the menu', () => {
  const progress = { segments_stored: 1 };
  const err = { stage: 's', message: 'm' };
  // What the server offers in each state (channel/actions.go), written out.
  const A = (...a) => a;
  const cases = [
    // status, headline as "action label" or null, menu items shown
    [{ running: false, mode: 'live', actions: A('restart') }, 'restart 啟動', []],
    [{ running: false, mode: 'live', actions: A() }, null, []],
    [{ running: false, mode: 'live', actions: A('restart', 'restore_to_live') }, 'restart 啟動', ['restore']],
    [{ running: true, mode: 'live', progress, actions: A('restart', 'transition_to_vod') }, null, ['restart', 'vod']],
    [{ running: true, mode: 'live', progress: { ...progress, source_error: err }, actions: A('restart', 'transition_to_vod') }, 'restart 重啟', ['vod']],
    [{ running: true, mode: 'static_ingesting', progress, actions: A('restart', 'transition_to_vod') }, null, ['restart', 'vod']],
    [{ running: true, mode: 'transitioning', progress, actions: A('restart') }, null, ['restart']],
    [{ running: true, mode: 'vod', progress, actions: A('restart', 'restore_to_live', 'export') }, 'export 匯出', ['restart', 'restore']],
    [{ running: true, mode: 'vod', progress, actions: A('export') }, 'export 匯出', []],
    [{ running: true, mode: 'vod', progress: { ...progress, source_error: err }, actions: A('restart', 'restore_to_live', 'export') }, 'restart 重啟', ['restore', 'export']],
    [{ running: true, mode: 'vod_failed', progress, actions: A('restart', 'transition_to_vod') }, 'vod 重試', ['restart']],
    // An action the server does not offer is not shown, whatever the mode says.
    [{ running: true, mode: 'vod', progress, actions: A('restart', 'restore_to_live') }, null, ['restart', 'restore']],
    [{ running: true, mode: 'vod', progress: { ...progress, source_error: err }, actions: A('restore_to_live') }, null, ['restore']],
    [{ running: true, mode: 'vod_failed', progress, actions: A('restart') }, 'restart 重啟', []],
    [{ running: true, mode: 'live', progress: { ...progress, source_error: err }, actions: A() }, null, []],
  ];
  for (const [status, headline, menu] of cases) {
    const refs = view(status);
    const name = `${status.running ? status.mode : 'stopped'}${status.progress?.source_error ? ' degraded' : ''} [${status.actions}]`;
    // A remedy is the row's button, solid; an export is a choice, and the detail's.
    const inRow = refs.primaryBtn, inDetail = refs.detailPrimaryBtn;
    const label = b => `${b.attrs['data-action']} ${b.text}`;
    const got = !inRow.hidden ? label(inRow) : !inDetail.hidden ? label(inDetail) : null;
    assert.equal(got, headline, name);
    assert.equal(inRow.hidden, !(headline && !headline.startsWith('export')), `${name}: a remedy is in the row`);
    assert.equal(inDetail.hidden, !(headline && headline.startsWith('export')), `${name}: an export is in the detail`);
    assert.equal(inRow.variant.cls, 'btn-main', `${name}: the row's button is solid`);
    assert.equal('variant' in inDetail, false, `${name}: the detail's button is not`);
    const shown = [['restart', refs.menuRestart], ['vod', refs.menuVod], ['restore', refs.menuRestore], ['export', refs.menuExport]]
      .filter(([, el]) => !el.hidden).map(([k]) => k);
    assert.deepEqual(shown, menu, name);
    assert.equal(refs.menuSep.hidden, menu.length === 0, `${name}: separator`);
  }
});

test('the stop button follows the stop action, and the tag tells an operator stop from a failed start', () => {
  const progress = { segments_stored: 1 };
  const shown = status => !view(status).stopBtn.hidden;
  assert.equal(shown({ running: true, mode: 'live', progress, actions: ['restart', 'stop', 'transition_to_vod'] }), true);
  assert.equal(shown({ running: true, mode: 'vod', progress, actions: ['restart', 'stop', 'export'] }), true);
  // Not offered: during a transition, an export, or while not running.
  assert.equal(shown({ running: true, mode: 'transitioning', progress, actions: ['restart'] }), false);
  assert.equal(shown({ running: true, mode: 'vod', progress, actions: ['export'] }), false);
  assert.equal(shown({ running: false, stopped: true, actions: ['restart'] }), false);
  assert.equal(shown({ running: false, stopped: false, actions: ['restart'] }), false);
  // The button is the stop action of its channel, and not the headline.
  const refs = view({ running: true, mode: 'live', progress, actions: ['restart', 'stop'] });
  assert.deepEqual([refs.primaryBtn.hidden, refs.detailPrimaryBtn.hidden], [true, true]);
  const html = pageHTML();
  assert.match(html, /<button class="btn" data-action="stop" data-f="stopBtn" hidden>停止<\/button>/);
  // Both kinds of channel that are not running offer 啟動 and sit in the
  // one group and under the one pill for channels that are not running.
  for (const stopped of [true, false]) {
    const st = { running: false, stopped, actions: ['restart'] };
    const v = view(st);
    assert.equal(`${v.primaryBtn.attrs['data-action']} ${v.primaryBtn.text}`, 'restart 啟動');
    assert.equal(v.modeBadge.text, stopped ? '已停止' : '未執行');
    assert.equal(itemView('c', {}, st).root.group, 'stopped');
    assert.equal(itemView('c', {}, st).root.mode, 'stopped');
  }
});

test('the play link is on the row of a running channel in any mode, and not on one that is not running', () => {
  const progress = { segments_stored: 1 };
  const err = { stage: 's', message: 'm' };
  const cases = [
    [{ running: true, mode: 'live', progress }, true],
    [{ running: true, mode: 'live', progress: { ...progress, source_error: err } }, true], // degraded
    [{ running: true, mode: 'static_ingesting', progress }, true],
    [{ running: true, mode: 'transitioning', progress }, true],
    [{ running: true, mode: 'vod', progress }, true],
    [{ running: true, mode: 'vod_failed', progress }, true],
    // Not running answers every public endpoint as a channel that is not there.
    [{ running: false, stopped: true, actions: ['restart'] }, false],
    [{ running: false, stopped: false, actions: ['restart'] }, false],
  ];
  for (const [status, shown] of cases) {
    const refs = view(status);
    const name = `${status.running ? status.mode : status.stopped ? 'stopped' : 'failed to start'}${status.progress?.source_error ? ' degraded' : ''}`;
    assert.equal(refs.playLink.hidden, !shown, name);
    assert.equal(refs.playLink.attrs.href, '/player/c', `${name}: href`);
  }
});

test('every ref a view writes exists in its template: item, export row and track row', () => {
  const html = pageHTML();
  const fieldsOf = id => new Set([...templateHTML(html, id).matchAll(/data-f="([^"]+)"/g)].map(m => m[1]));
  const check = (tpl, minRefs, views) => {
    const inTemplate = fieldsOf(tpl);
    const written = new Set(views.flatMap(v => Object.keys(v)));
    assert.ok(written.size >= minRefs, `views of ${tpl} wrote only ${written.size} refs`);
    for (const name of written) assert.ok(inTemplate.has(name), `a view writes ${name}, which ${tpl} lacks`);
  };

  const all = ['restart', 'transition_to_vod', 'restore_to_live', 'export', 'add_keys'];
  const track = { period_id: '0', as_id: '1', rep_id: 'v1', media_type: 'video', width: 160, height: 90, codecs: 'avc1',
    published: 5, committed: 4, expired: 1, max_seg_no: 9 };
  const progress = {
    segments_stored: 5, total_segments: 10, total_known: true, bytes_stored: 2048, segments_per_sec: 2,
    bytes_per_sec: 100, eta_seconds: 60, queue_depth: 3, started_at: '2026-11-01T10:00:00Z',
    segments_dropped: 1, segments_failed: 2, last_segment_error: { stage: 's', rep_id: 'v', seg_no: 4, message: 'm' },
  };
  const statuses = [
    { running: false, mode: 'live', actions: ['restart'] },
    { running: true, mode: 'live', actions: all },
    { running: true, mode: 'live', progress, actions: all, source_status: { origin_type: 'dynamic' } },
    { running: true, mode: 'live', progress: { ...progress, source_error: { stage: 's', message: 'm' } }, actions: all },
    { running: true, mode: 'static_ingesting', progress, actions: all, source_status: { poll_targets: 2, ended_targets: 1 } },
    { running: true, mode: 'static_ingesting', progress: { ...progress, total_capped: true }, actions: all },
    { running: true, mode: 'static_ingesting', progress: { ...progress, total_known: false }, actions: all },
    { running: true, mode: 'transitioning', progress, actions: all },
    { running: true, mode: 'vod', progress, actions: all, vod_warnings: ['w'], decrypt_warnings: [{ kind: 'k', message: 'm' }],
      export: { state: 'running', progress: { done_bytes: 1, total_bytes: 4 } } },
    { running: true, mode: 'vod', progress, actions: all, export: { state: 'running' } },
    { running: true, mode: 'vod', progress, actions: all, export: { state: 'queued' } },
    { running: true, mode: 'vod_failed', progress, actions: all, vod_warnings: ['w'] },
    { running: true, mode: 'vod', progress, actions: all, tracks: [track] },
    { running: true, mode: 'vod', progress, actions: all, disk: { data_bytes: 5, export_bytes: 0 } },
    { running: true, mode: 'live', progress, actions: all, ingest_hold: { reason: 'low_disk_space', since: '2026-12-08T10:15:00Z', free_bytes: 1, resume_at_bytes: 2 } },
  ];
  const cfg = { title: 'T', source_url: 'u', content_key_ids: ['k'] };
  check('channelItemTpl', 45, [
    ...statuses.map(status => itemView('c', cfg, status).refs),
    ...[[], [job('e', 'completed')]].map(exports => itemView('c', cfg, statuses[1], exports).refs),
  ]);
  const withExports = itemView('c', cfg, statuses[1], [job('e', 'completed')]).refs;
  assert.deepEqual([withExports.exportsBox, withExports.exportsSummary], [{ hidden: false }, { text: '匯出檔案（1）' }]);
  assert.deepEqual(itemView('c', cfg, statuses[1], []).refs.exportsBox, { hidden: true });
  assert.equal('exportsBox' in itemView('c', cfg, statuses[1]).refs, false, 'no Export news writes neither ref');
  assert.equal('exportsSummary' in itemView('c', cfg, statuses[1]).refs, false);

  const { exportRowView } = exportDrawer;
  const jobs = ['queued', 'running', 'completed', 'failed', 'canceled'].map(state =>
    job('e', state, state === 'failed' ? { error: { code: 'disk_full', detail: 'd' } } : { progress: { done_bytes: 1, total_bytes: 2 } }));
  check('exportRowTpl', 9, jobs.flatMap(j => [true, false].map(showChannel => exportRowView(j, showChannel).refs)));

  const { diskView } = dashboard;
  const leftover = (name, data_bytes, export_bytes) => ({ name, data_bytes, export_bytes });
  check('leftoverRowTpl', 2, [{ used_bytes: 1, leftovers: [leftover('a', 1, 2), leftover('b', 0, 0)] }, null]
    .flatMap(d => diskView(d).leftovers.map(l => l.refs)));
  assert.deepEqual([...fieldsOf('leftoverRowTpl')].sort(), ['name', 'size']);

  const { trackRowView } = itemViewModule;
  check('trackRowTpl', 6, [trackRowView(track).refs, trackRowView({ ...track, language: 'en', media_type: 'audio' }).refs]);
  // A track's two rows hold nothing the view leaves empty, and the row of
  // counts has a cell under each of the table's headings.
  assert.deepEqual([...fieldsOf('trackRowTpl')].sort(), Object.keys(trackRowView(track).refs).sort());
  const heads = templateHTML(html, 'channelItemTpl').match(/<table class="tracks"[\s\S]*?<\/table>/)[0].match(/<th /g).length;
  const [counts, detail] = templateHTML(html, 'trackRowTpl').split('</tr>');
  assert.equal(counts.match(/<t[hd] /g).length, heads);
  assert.match(detail, new RegExp(`colspan="${heads}" data-f="detail"`));
});

test('a track row shows its identity and counts as text; a detail hides its track box without tracks', () => {
  const { trackRowView } = itemViewModule;
  const t = { period_id: '0', as_id: '1', rep_id: 'v<b>', media_type: 'video', width: 160, height: 90, codecs: 'avc1',
    published: 1500, committed: 4, expired: 1, max_seg_no: 9 };
  const r = trackRowView(t).refs;
  assert.equal(r.repId.text, 'v<b>');
  assert.equal(r.published.text, fmt.int(1500));
  assert.equal(r.maxSegNo.text, fmt.int(9));
  // What the track is, on one line: type, spec, then language or name.
  const detail = track => trackRowView(track).refs.detail.text;
  assert.equal(detail(t), '影像 · 160×90', 'no language and no name');
  assert.equal(detail({ ...t, name: 'Main' }), '影像 · 160×90 · Main');
  assert.equal(detail({ ...t, name: 'Main', language: 'en' }), '影像 · 160×90 · en');
  assert.equal(detail({ rep_id: 'a', media_type: 'audio', language: 'zh' }), '音訊 · zh', 'a track without a spec shows no dash for it');

  const none = view({ running: true, mode: 'vod', actions: [] });
  assert.equal(none.tracksBox.hidden, true);
  const two = view({ running: true, mode: 'vod', actions: [], tracks: [t, { ...t, rep_id: 'v2' }] });
  assert.equal(two.tracksBox.hidden, false);
  assert.equal(two.tracksSummary.text, '每軌明細（2）');
});

test("a detail's track table holds one tbody per track, and drops a track that is gone", () => {
  const html = pageHTML();
  const names = [...templateHTML(html, 'trackRowTpl').matchAll(/data-f="([^"]+)"/g)].map(m => m[1]);
  // The template as the page has it: a <tbody> that holds every ref.
  const clone = () => {
    const body = fakeEl('tbody');
    const cells = names.map(f => Object.assign(fakeEl('td'), { dataset: { f } }));
    body.querySelectorAll = sel => (sel === '[data-f]' ? cells : []);
    return { querySelector: sel => (sel === 'tbody' ? body : null) };
  };
  const document = { getElementById: id => (id === 'trackRowTpl' ? { content: { cloneNode: clone } } : null) };
  const items = domHarness('items.js', { document, imports: itemsImports, ...syncTimers });
  const table = fakeEl('table');
  const item = { refs: { tracksTable: table }, trackRows: new Map() };
  const track = (rep_id, published) => ({ period_id: '0', as_id: '1', rep_id, media_type: 'video', published, committed: 0, expired: 0, max_seg_no: published });
  const shown = () => table.children.map(b => `${b.tag} ${b.querySelectorAll('[data-f]').map(c => c.textContent).join('|')}`);

  items.renderTracks(item, [track('v1', 5), track('v2', 7)]);
  assert.deepEqual(shown(), ['tbody v1|5|0|0|5|影像', 'tbody v2|7|0|0|7|影像']);
  const [first, second] = table.children;
  items.renderTracks(item, [track('v1', 6), track('v2', 7)]);
  assert.deepEqual(shown(), ['tbody v1|6|0|0|6|影像', 'tbody v2|7|0|0|7|影像']);
  assert.deepEqual(table.children, [first, second], 'a poll rewrites the rows it has, and makes none');
  items.renderTracks(item, [track('v2', 8)]);
  assert.deepEqual(table.children, [second]);
  assert.deepEqual(shown(), ['tbody v2|8|0|0|8|影像']);
});

test("a detail's track rows stand in the order of the tracks given, after the table's head, and a row in place is not moved", () => {
  const nodes = itemTemplates(pageHTML());
  const items = domHarness('items.js', { document: { getElementById: id => nodes[id], createElement: fakeEl }, imports: itemsImports, ...syncTimers });
  const table = fakeEl('table');
  const head = table.appendChild(fakeEl('thead'));
  const item = { refs: { tracksTable: table }, trackRows: new Map() };
  const moved = [];
  const insert = table.insertBefore;
  table.insertBefore = (node, ref) => { moved.push(node); insert(node, ref); };
  const idOf = body => body.querySelectorAll().find(r => r.dataset.f === 'repId').textContent;
  const draw = (...ids) => {
    moved.length = 0;
    items.renderTracks(item, ids.map(rep_id => ({ period_id: '0', as_id: '1', rep_id, media_type: 'video', published: 1, committed: 0, expired: 0, max_seg_no: 1 })));
    assert.equal(table.children[0], head, 'the head stays first');
    return table.children.slice(1).map(idOf);
  };
  const bodyOfTrack = id => table.children.slice(1).find(body => idOf(body) === id);

  assert.deepEqual(draw('a', 'c'), ['a', 'c']);
  const [a, c] = [bodyOfTrack('a'), bodyOfTrack('c')];
  assert.deepEqual(draw('a', 'b', 'c'), ['a', 'b', 'c'], 'a track that was not there goes in its place');
  assert.deepEqual([bodyOfTrack('a'), bodyOfTrack('c')], [a, c], 'the rows that stay are the same elements');
  assert.deepEqual(moved, [bodyOfTrack('b')], 'and only the new one is put in');
  assert.deepEqual(draw('a', 'b', 'c'), ['a', 'b', 'c']);
  assert.deepEqual(moved, [], 'the same tracks again: nothing moves');
  assert.deepEqual(draw('c', 'a', 'b'), ['c', 'a', 'b'], 'a new order is followed');
  assert.equal(bodyOfTrack('c'), c);
  assert.deepEqual(draw('c', 'b'), ['c', 'b'], 'a track that is gone goes');
  assert.deepEqual(draw(), []);
});

test('a channel is degraded only while running, in a failed VOD build or with a source error', () => {
  const { isDegraded, summarize } = itemViewModule;
  const err = { source_error: { stage: 's', message: 'm' } };
  const cases = [
    [{ running: true, mode: 'live' }, false],
    [{ running: true }, false],
    [{ running: true, mode: 'live', progress: err }, true],
    [{ running: true, mode: 'vod', progress: err }, true],
    [{ running: true, mode: 'vod_failed' }, true],
    [{ running: true, mode: 'vod_failed', progress: err }, true],
    [{ running: false, mode: 'live' }, false],
    [{ running: false, mode: 'live', progress: err }, false],
    [{ running: false, mode: 'vod_failed' }, false],
  ];
  for (const [status, want] of cases) {
    assert.equal(isDegraded(status), want, JSON.stringify(status));
    assert.equal(summarize({ c: { config: {}, status } }).degraded, want ? 1 : 0, `summary: ${JSON.stringify(status)}`);
    assert.equal(itemView('c', {}, status).root.degraded, want ? '1' : '', `item: ${JSON.stringify(status)}`);
  }
});

test('the summary adds up what running channels move and hold', () => {
  const { summarize } = itemViewModule;
  const s = summarize({
    a: { status: { running: true, mode: 'live', progress: { bytes_per_sec: 1000, bytes_stored: 4096 } } },
    b: { status: { running: true, mode: 'vod', progress: { bytes_stored: 1024 } } },
    c: { status: { running: true, mode: 'static_ingesting' } },
    d: { status: { running: false, mode: 'live' } },
  });
  assert.deepEqual(
    [s.total, s.running, s.stopped, s.bytesPerSec],
    [4, 3, 1, 1000],
  );
  assert.equal('bytes' in s, false, 'what the channels hold is on their rows, not in the page summary');
});

test('channels are grouped: needing attention first, then healthy, then stopped, each by id', () => {
  const { groupChannels } = itemViewModule;
  const err = { source_error: { stage: 's', message: 'm' } };
  const ch = status => ({ config: {}, status });
  const data = {
    z: ch({ running: true, mode: 'live' }),
    b: ch({ running: false, mode: 'live', progress: err }),
    m: ch({ running: true, mode: 'vod_failed' }),
    a: ch({ running: true, mode: 'vod' }),
    c: ch({ running: true, mode: 'live', progress: err }),
    y: ch({ running: false }),
  };
  const groups = groupChannels(data);
  assert.deepEqual(plain(groups), [
    { key: 'attention', label: '需要處理', ids: ['c', 'm'] },
    { key: 'healthy', label: '正常', ids: ['a', 'z'] },
    { key: 'stopped', label: '未執行', ids: ['b', 'y'] },
  ]);

  // A group with no channel is left out, so no heading stands over nothing.
  assert.deepEqual(groupChannels({ a: data.a, y: data.y }).map(g => g.key), ['healthy', 'stopped']);
  assert.deepEqual(groupChannels({}), []);

  // Each item carries its group's key, which the filter counts headings by.
  for (const g of groups) {
    for (const id of g.ids) assert.equal(itemView(id, {}, data[id].status).root.group, g.key, id);
  }
});

test('placing the list moves only what is out of place, and leaves other children after it', () => {
  const list = fakeEl();
  const items = domHarness('items.js', { document: {}, imports: itemsImports, ...syncTimers });
  const [head, a, b, c, note] = ['head', 'a', 'b', 'c', 'note'].map(name => Object.assign(fakeEl(), { name }));
  const names = () => list.children.map(e => e.name);
  let moves = [];
  const insert = list.insertBefore;
  list.insertBefore = (n, ref) => { moves.push(n.name); insert(n, ref); };

  // The first placing puts in everything, ahead of a child it does not manage.
  list.appendChild(note);
  items.placeInOrder(list, [head, a, b, c]);
  assert.deepEqual(names(), ['head', 'a', 'b', 'c', 'note']);

  // Nothing changed: nothing moves, so a focused button keeps its focus.
  moves = [];
  items.placeInOrder(list, [head, a, b, c]);
  assert.deepEqual(moves, []);

  // One item goes to the front: that item moves and no other.
  items.placeInOrder(list, [head, c, a, b]);
  assert.deepEqual(names(), ['head', 'c', 'a', 'b', 'note']);
  assert.deepEqual(moves, ['c']);

  // That item goes back down: again it alone moves, neither the items it
  // passes nor the child it lands in front of.
  moves = [];
  items.placeInOrder(list, [head, a, b, c]);
  assert.deepEqual(names(), ['head', 'a', 'b', 'c', 'note']);
  assert.deepEqual([...new Set(moves)], ['c']);

  // The same when it lands in front of a placed item rather than at the end.
  items.placeInOrder(list, [head, c, a, b]);
  moves = [];
  items.placeInOrder(list, [head, a, c, b]);
  assert.deepEqual(names(), ['head', 'a', 'c', 'b', 'note']);
  assert.deepEqual([...new Set(moves)], ['c']);

  // A node no longer placed ends up after the ones that are.
  items.placeInOrder(list, [a, b]);
  assert.deepEqual(names().slice(0, 2), ['a', 'b']);
});

test('the allow-holes row shows when holes can be overridden, and stays while allowed holes remain', () => {
  const { allowHolesRowVisible } = exportDrawer;
  const holes = [{ rep_id: 'v', count: 1 }];
  assert.equal(allowHolesRowVisible(null, true), false, 'no answer');
  assert.equal(allowHolesRowVisible(undefined, false), false);
  assert.equal(allowHolesRowVisible({ overridable: true, holes }, false), true);
  assert.equal(allowHolesRowVisible({ overridable: true }, false), true);
  assert.equal(allowHolesRowVisible({ overridable: false, holes }, true), true, 'allowed holes are still holes');
  assert.equal(allowHolesRowVisible({ overridable: false, holes }, false), false);
  assert.equal(allowHolesRowVisible({ overridable: false, holes: [] }, true), false);
  assert.equal(allowHolesRowVisible({ overridable: false }, true), false);
});

test('the content keys box follows the add_keys action', () => {
  assert.equal(view({ running: true, mode: 'live', actions: ['restart', 'add_keys'] }).keysBox.hidden, false);
  assert.equal(view({ running: true, mode: 'live', actions: ['restart'] }).keysBox.hidden, true);
});

test('a live row holds its rate, bandwidth and stored bytes; an ingest without a total keeps the cumulative count in the detail', () => {
  const p = { segments_stored: 48213, bytes_stored: 2048, segments_per_sec: 2, bytes_per_sec: 0 };

  const live = view({ running: true, mode: 'live', progress: p });
  assert.deepEqual([live.cellHead.hidden, live.cellRate.hidden, live.cellBw.hidden], [true, false, false]);
  assert.equal(`${live.statRate.text} ${live.statRateU.text}`, '2.0 段/秒');
  assert.equal(live.statBw.text, '—', 'an idle rate is a dash');
  assert.equal(`${live.statBytes.text} ${live.statBytesU.text}`, '2.0 KiB');
  assert.equal(live.factSegs.text, '已處理 48,213 段', 'the count is in the detail');
  assert.equal(live.metaRate.text, '', 'the rate is not repeated below');

  const ingest = view({ running: true, mode: 'static_ingesting', progress: p });
  assert.deepEqual([ingest.cellHead.hidden, ingest.cellRate.hidden, ingest.cellBw.hidden], [false, true, true]);
  assert.equal(ingest.progMain.text, '已處理 48,213');
  assert.equal(ingest.factSegs.text, '', 'only a live channel counts segments in its facts');

  const stopped = view({ running: false, mode: 'live' });
  assert.deepEqual([stopped.cellHead.hidden, stopped.cellRate.hidden, stopped.statRate.text], [true, false, '—']);
});

test('every failure code the Go side defines reads as text, not as the raw code', () => {
  const codes = [...names.export_reason_codes, ...names.export_failure_codes];
  assert.ok(codes.length >= 20, `found only ${codes.length} codes in admin-names.json`);
  for (const code of codes) {
    // With no reasons, as a job fails before it has any (disk_full) or after
    // its first Reason (the other codes), and with a detail.
    for (const err of [{ code }, { code, detail: 'd' }]) {
      const { text } = fmt.exportErrorText(err);
      assert.ok(text && !text.includes(code), `${code} renders as ${JSON.stringify(text)}`);
    }
  }
  assert.deepEqual(plain(fmt.exportErrorText({ code: 'unsupported_codec', detail: 'hev1' })), { text: '不支援的編碼', detail: 'hev1' });
  assert.deepEqual(plain(fmt.exportErrorText({ code: 'brand_new' })), { text: '未知錯誤（brand_new）', detail: '' });
});

test('API errors read as Chinese by field and code, and name their form field', () => {
  const rows = [
    [{ code: 'required', field: 'source_url' }, 'source_url', '請填寫來源 URL。'],
    [{ code: 'unsupported_scheme', field: 'source_url' }, 'source_url', '來源 URL 必須以 http:// 或 https:// 開頭。'],
    [{ code: 'invalid_value', field: 'source_type' }, 'source_type', '來源類型只能是 DASH 或 HLS。'],
    [{ code: 'invalid_value', field: 'key_mode' }, 'key_mode', '加密內容處理的選項不正確。'],
    [{ code: 'malformed_key', field: 'content_keys', item: 1 }, 'content_keys', '第 1 組金鑰格式不正確：每行一組 kid:key，各 32 位十六進位。'],
    [{ code: 'duplicate_kid', field: 'content_keys', item: 3 }, 'content_keys', '第 3 組金鑰的 KID 和前面重複。'],
    [{ code: 'strands_keys', field: 'source_type' }, 'source_type', '入庫時解密的頻道不能改來源類型：加密設定和金鑰在新增時就固定了。要換來源類型，請刪除頻道後再新增一次。'],
    [{ code: 'channel_exists' }, null, '已經有相同 ID 的頻道。'],
  ];
  for (const [err, field, text] of rows) {
    assert.deepEqual(plain(fmt.failureText('', { message: 'server words', ...err })), { text, field, detail: '' }, JSON.stringify(err));
  }
  assert.deepEqual(plain(fmt.failureText('重啟失敗', { message: 'disk on fire', code: 'internal_error' })),
    { text: '重啟失敗。', field: null, detail: 'disk on fire' },
    'an unknown error: what failed in Chinese, and the server words kept as detail');
  assert.equal(fmt.failureText('', { message: 'm', code: 'invalid_value', field: 'title' }).detail, 'm',
    'a code is translated only for the field it was written for');
  assert.equal(fmt.failureText('重啟失敗', { message: 'channel not found', code: 'channel_not_found' }).text, '重啟失敗：找不到這個頻道，可能已經被刪除。');
  // An action answered 401 says what the poll says, while the login page loads.
  assert.deepEqual(plain(fmt.failureText('重啟失敗', { message: 'unauthorized', status: 401, code: 'unauthorized' })),
    { text: '重啟失敗：登入已失效，正在前往登入頁…', field: null, detail: '' });
  assert.deepEqual(plain(fmt.failureText('', {})), { text: '操作失敗。', field: null, detail: '' });
});

// Errors the admin API can answer that this page has no text for, and why the
// operator does not meet them in ordinary use. Each is checked below: an entry
// the page does have text for, or one the Go side no longer has, fails.
const NO_TEXT = {
  invalid_request: 'a body that does not parse, purge that is not true/false, or no video_rep: the page sends JSON.stringify output, ?purge=true or nothing, and keeps Start off without a video',
  export_file_missing: 'only the download answers it, which is a plain link the browser follows, not an api.js call',
  export_rejected: 'only a refused start answers it (409, 507), which export-drawer words by status and the re-check explains with the reasons',
  internal: 'an error that carries no code at all (a server fault such as a failed write); the page shows what failed and the server words as detail',
};
const errorKey = e => (e.field ? `${e.field}/${e.code}` : e.code);

test('every admin error code the Go side defines reads as text, unless it is listed as one the operator does not meet', () => {
  assert.ok(names.errors.length >= 20, `found only ${names.errors.length} errors in admin-names.json`);
  for (const err of names.errors) {
    const key = errorKey(err);
    const f = fmt.failureText('', { message: 'server words', code: err.code, field: err.field, item: 1 });
    if (NO_TEXT[key]) {
      assert.equal(f.detail, 'server words', `${key} has text now; remove it from NO_TEXT`);
      continue;
    }
    assert.equal(f.detail, '', `${key} has no text`);
    assert.equal(f.field, err.field || null);
  }
  const defined = new Set(names.errors.map(errorKey));
  for (const key of Object.keys(NO_TEXT)) assert.ok(defined.has(key), `NO_TEXT lists ${key}, which the Go side no longer defines`);
});

// A running channel of each kind the names file lists, one item per mode.
test('every Channel mode the Go side defines has a label, a class and no raw name on its item', () => {
  assert.ok(names.modes.length >= 5, `found only ${names.modes.length} modes`);
  for (const mode of names.modes) {
    assert.notEqual(fmt.modeLabel(mode), mode, `${mode} has no label`);
    assert.ok(fmt.modeClass(mode), `${mode} has no class`);
    const refs = plain(view({ running: true, mode, progress: { segments_stored: 1 }, actions: ['restart'] }));
    for (const [ref, v] of Object.entries(refs)) {
      assert.ok(!(v.text || '').includes(mode), `the item writes ${mode} as text in ${ref}: ${JSON.stringify(v.text)}`);
    }
  }
});

test('every Export state the Go side defines has a label and a tag class, and no raw name in a row or a detail line', () => {
  assert.ok(names.export_states.length >= 5, `found only ${names.export_states.length} states`);
  for (const state of names.export_states) {
    assert.notEqual(fmt.exportStateLabel(state), state, `${state} has no label`);
    const row = plain(exportDrawer.exportRowView(job('e', state), true)).refs.state;
    assert.match(row.cls, /^tag \S/, `${state}: the tag has no class of its own: ${JSON.stringify(row.cls)}`);
    assert.ok(!row.text.includes(state), `the row writes ${state} as text: ${JSON.stringify(row.text)}`);
    const line = fmt.exportLine(job('e', state));
    assert.ok(!line.includes(state), `the detail line writes ${state}: ${JSON.stringify(line)}`);
  }
});

test('every action the Go side defines changes the item when it alone is offered', () => {
  // A status in which the page can show the action; the item of that status
  // with no actions offered is what it must differ from.
  const statusFor = {
    restart: { running: true, mode: 'live' },
    stop: { running: true, mode: 'live' },
    transition_to_vod: { running: true, mode: 'live' },
    restore_to_live: { running: true, mode: 'vod' },
    export: { running: true, mode: 'vod' },
    add_keys: { running: true, mode: 'live' },
  };
  assert.ok(names.actions.length >= 5, `found only ${names.actions.length} actions`);
  for (const action of names.actions) {
    const base = statusFor[action];
    assert.ok(base, `no status is chosen for action ${action}; the page may not know it`);
    const progress = { segments_stored: 1 };
    assert.notDeepEqual(plain(view({ ...base, progress, actions: [action] })), plain(view({ ...base, progress, actions: [] })),
      `offering ${action} changes nothing on the item`);
  }
  for (const action of Object.keys(statusFor)) assert.ok(names.actions.includes(action), `statusFor lists ${action}, which the Go side no longer defines`);
});

test('a failed create shows its error under the field it names, and names the field by the buttons', async () => {
  const h = formsDom();
  const form = h.node('addForm');
  form.id = 'addForm';
  const band = Object.assign(fakeEl('p'), { hidden: true });
  form.querySelector = sel => (sel === '[data-form-error]' ? band : sel.includes('submit') ? form.button : null);
  // Whatever showFormError added, so clearFormError can be checked.
  const notes = [], invalid = [], described = [];
  form.querySelectorAll = sel => ({
    '.field-error': notes.map(n => ({ remove: () => notes.splice(notes.indexOf(n), 1) })),
    '[aria-invalid="true"]': invalid.map(n => ({ removeAttribute: () => invalid.splice(invalid.indexOf(n), 1) })),
    '[aria-describedby]': described.map(n => ({ removeAttribute: () => described.splice(described.indexOf(n), 1) })),
  }[sel] || []);
  let focused = null;
  form.elements.source_url = {
    disabled: false,
    setAttribute: (k, v) => { if (k === 'aria-invalid' && v === 'true') invalid.push('source_url'); if (k === 'aria-describedby') described.push(v); },
    insertAdjacentElement: (where, el) => { assert.equal(where, 'afterend'); notes.push(el); },
    focus: () => { focused = 'source_url'; },
  };
  h.ctx.openAdd();

  const first = h.submit('addForm');
  h.calls[0].reject(Object.assign(new Error('source_url: source_url must use http or https scheme'), { code: 'unsupported_scheme', field: 'source_url' })); await first;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].textContent, '來源 URL 必須以 http:// 或 https:// 開頭。', 'the message sits under the field');
  assert.deepEqual(described, [notes[0].id], 'and the field is described by it');
  assert.equal(band.hidden, false);
  assert.equal(band.textContent, '無法新增頻道：請修正「來源 URL」。', 'the band by the buttons names the field');
  assert.deepEqual(invalid, ['source_url']);
  assert.equal(focused, 'source_url');
  assert.equal(h.node('addOverlay').classList.contains('open'), true, 'the drawer stays open');
  assert.equal(h.messages.length, 0, 'nothing goes to the toast behind the overlay');

  const second = h.submit('addForm');
  assert.equal(band.hidden, true, 'a new attempt clears the old error');
  assert.deepEqual([notes.length, invalid.length, described.length], [0, 0, 0], 'and every mark it left');
  h.calls[1].reject(new Error('store error: disk full')); await second;
  assert.equal(band.textContent, '無法新增頻道。', 'an error about no field goes in the band');
  assert.equal(band.children[0].textContent, '技術細節：store error: disk full', 'with the server words on their own line');
  assert.equal(notes.length, 0);
});

// ── The channel actions ─────────────────────────────────────────────────────

// A channel as the last poll gave it.
const infoOf = (status, config = {}) => ({ config: { title: '體育台', ...config }, status });
const LIVE = { running: true, mode: 'live' }, NOT_RUNNING = { running: false, stopped: true }, VOD = { running: true, mode: 'vod' };

test('what an action is called and asks, for each state of the channel', () => {
  const spec = (action, info, cleanup) => channelActions.actionSpec(action, 'ch1', info, cleanup);
  const isVOD = { is_vod: true };
  for (const [name, action, info, title, body, confirmLabel, done, failed] of [
    ['a live channel is restarted', 'restart', infoOf(LIVE), '重啟「體育台」？',
      '播放會短暫中斷，頻道會重新連上來源。', '重啟', '已重啟', '重啟失敗'],
    ['one whose conversion failed is live still', 'restart', infoOf({ running: true, mode: 'vod_failed' }), '重啟「體育台」？',
      '播放會短暫中斷，頻道會重新連上來源。', '重啟', '已重啟', '重啟失敗'],
    ['a VOD is loaded again', 'restart', infoOf(VOD, isVOD), '重啟「體育台」？',
      '播放會短暫中斷，頻道會重新載入已錄下的 VOD。', '重啟', '已重啟', '重啟失敗'],
    ['a channel that is not running is started', 'restart', infoOf(NOT_RUNNING), '啟動「體育台」？',
      '頻道會開始擷取來源，之後 gateway 重新啟動時也會自動啟動它。', '啟動', '已啟動', '啟動失敗'],
    ['so is one that failed to start', 'restart', infoOf({ running: false, start_failure: { message: 'm' } }), '啟動「體育台」？',
      '頻道會開始擷取來源，之後 gateway 重新啟動時也會自動啟動它。', '啟動', '已啟動', '啟動失敗'],
    ['a stopped VOD is offered again', 'restart', infoOf(NOT_RUNNING, isVOD), '啟動「體育台」？',
      '頻道會重新提供已錄下的 VOD，之後 gateway 重新啟動時也會自動啟動它。', '啟動', '已啟動', '啟動失敗'],
    ['a stop says what stays', 'stop', infoOf(LIVE), '停止「體育台」？',
      '停止後觀眾無法播放這個頻道。頻道的設定和已錄下的資料都會保留，之後可以按「啟動」重新開始。', '停止', '已停止', '停止失敗'],
    ['a conversion says what it does', 'vod', infoOf(LIVE), '把「體育台」轉成 VOD？',
      '頻道會停止擷取直播，把已錄下的片段轉成 VOD。之後可以從「更多」還原成直播。', '轉成 VOD', '已開始轉成 VOD', '轉成 VOD 失敗'],
    ['a retried one that it is a second try', 'vod', infoOf({ running: true, mode: 'vod_failed' }), '再試一次把「體育台」轉成 VOD？',
      '會用已錄下的片段再試一次。之後可以從「更多」還原成直播。', '重試', '已開始轉成 VOD', '轉成 VOD 失敗'],
    ['no title: the ID', 'stop', infoOf(LIVE, { title: '' }), '停止「ch1」？',
      '停止後觀眾無法播放這個頻道。頻道的設定和已錄下的資料都會保留，之後可以按「啟動」重新開始。', '停止', '已停止', '停止失敗'],
  ]) assert.deepEqual(spec(action, info), { ask: { title, body: [body], confirmLabel }, done, failed }, name);
  assert.equal(spec('restart', null).ask.title, '啟動「ch1」？', 'a channel that left the list is asked about by its ID');
});

test('a restore to live says what the resolved history deletes: a window only under on_expire', () => {
  const ask = (history, cleanup) => channelActions.actionSpec('restore-live', 'ch1', infoOf({ ...VOD, history }, { is_vod: true }), cleanup).ask;
  const title = '把「體育台」還原成直播？', confirmLabel = '還原成直播';
  const kept = { title, body: ['頻道會重新開始擷取直播，已錄下的片段不會刪除。'], warning: '', destructive: false, confirmLabel };
  const deletes = warning => ({ title, body: ['頻道會重新開始擷取直播。'], warning, destructive: true, confirmLabel });
  const limited = deletes('這個頻道設定為「有上限」：還原後約一分鐘內，超過上限的舊片段就會被刪除，無法復原。');
  const window = deletes('還原後，頻道一存入新片段，直播視窗以外的舊片段就會被刪除，無法復原。');
  // '' is before the disk's first answer; it is asked about as on_expire.
  for (const cleanup of ['', 'disabled', 'on_expire']) {
    assert.deepEqual(ask({ mode: 'all' }, cleanup), kept, `all, ${cleanup}`);
    assert.deepEqual(ask({ mode: 'limited', max_age_seconds: 3600 }, cleanup), limited, `limited, ${cleanup}`);
    assert.deepEqual(ask({ mode: 'window' }, cleanup), cleanup === 'disabled' ? kept : window, `window, ${cleanup}`);
  }
  assert.deepEqual(ask(undefined, 'on_expire'), kept, 'a status without history');
});

test('an action is sent once confirmed, says how it went, and refreshes the list only when it was done', async () => {
  const log = [];
  let agree = false, refuse = null;
  const send = name => async id => { log.push([name, id]); if (refuse) throw refuse; };
  const actions = channelActions.channelActions({
    api: { restartChannel: send('restart'), stopChannel: send('stop'), transitionToVOD: send('vod'), restoreToLive: send('restore') },
    confirm: async o => { log.push(['ask', o.title]); return agree; },
    notify: (...a) => log.push(a), changed: () => log.push(['changed']),
    channel: () => infoOf(LIVE), cleanup: () => 'on_expire',
  });
  const run = async action => { log.length = 0; await actions[action]('ch1'); return plain(log); };
  for (const [action, name, title, done, failed] of [
    ['restart', 'restart', '重啟「體育台」？', '已重啟', '重啟失敗'],
    ['stop', 'stop', '停止「體育台」？', '已停止', '停止失敗'],
    ['vod', 'vod', '把「體育台」轉成 VOD？', '已開始轉成 VOD', '轉成 VOD 失敗'],
    ['restore-live', 'restore', '把「體育台」還原成直播？', '已還原成直播', '還原成直播失敗'],
  ]) {
    agree = false;
    assert.deepEqual(await run(action), [['ask', title]], `${action}: declining sends nothing and says nothing`);
    agree = true; refuse = null;
    assert.deepEqual(await run(action), [['ask', title], [name, 'ch1'], [done, 'ok'], ['changed']], action);
    refuse = Object.assign(new Error('boom'), { code: 'internal_error' });
    assert.deepEqual(await run(action), [['ask', title], [name, 'ch1'], [`${failed}。`, 'err', { detail: 'boom' }]], `${action} refused`);
  }
  for (const [code, text] of [['wrong_mode', /不能做這個操作/], ['export_active', /匯出/], ['channel_not_running', /沒有在執行/]]) {
    refuse = Object.assign(new Error('server words'), { code, status: 409 });
    const [message, kind, { detail }] = (await run('stop')).at(-1);
    assert.deepEqual([kind, detail], ['err', ''], `${code} has text of its own`);
    assert.match(message, /^停止失敗：/);
    assert.match(message, text, code);
  }
});

test('a button of the list runs its action on what the last poll said', async () => {
  const asked = [], sent = [];
  const send = name => async id => { sent.push([name, id]); };
  const h = rowsPage({
    api: { restartChannel: send('restart'), stopChannel: send('stop'), transitionToVOD: send('vod'), restoreToLive: send('restore') },
    confirm: async o => { asked.push(o); return true; },
  });
  const press = async action => {
    const btn = { dataset: { action }, closest: () => ({ dataset: { channelId: 'v' } }) };
    h.list.dispatch('click', { target: { closest: () => btn } });
    await new Promise(r => setImmediate(r));
  };
  const vod = { v: infoOf({ ...VOD, history: { mode: 'window' } }, { is_vod: true }) };
  h.poll(vod, { history_default: DEF_ALL, cleanup: 'disabled' });
  for (const action of ['restart', 'stop', 'vod', 'restore-live']) await press(action);
  assert.deepEqual(sent, [['restart', 'v'], ['stop', 'v'], ['vod', 'v'], ['restore', 'v']]);
  assert.match(asked[0].body[0], /已錄下的 VOD/);
  assert.deepEqual(h.said, [['已重啟', 'ok'], ['已停止', 'ok'], ['已開始轉成 VOD', 'ok'], ['已還原成直播', 'ok']]);
  assert.equal(h.refreshes(), 4, 'the list is read again at once after each');
  assert.equal(asked[3].destructive, false, 'a window deletes nothing under cleanup disabled');
  h.poll({ v: infoOf(NOT_RUNNING, { is_vod: true, title: '新名' }) });
  await press('restart');
  assert.equal(asked[4].title, '啟動「新名」？', 'the newest poll, not the one before');
  h.poll(vod, { history_default: DEF_ALL, cleanup: 'on_expire' });
  await press('restore-live');
  assert.equal(asked[5].destructive, true);
  h.poll({});
  assert.equal(h.items.channelFor('v'), null, 'an emptied list keeps no channel');
});

test('a purge that left data behind says so without a failure lead and keeps the dialog open', async () => {
  const text = '頻道已刪除，但有些資料沒能從磁碟移除。留下的資料夾列在本頁最下方的「已刪除頻道留下的資料」，要在主機上手動刪除。';
  assert.deepEqual(plain(fmt.failureText('無法刪除頻道', { message: 'server words', code: 'purge_incomplete', status: 500 })),
    { text, field: null, detail: '' });
  assert.equal(fmt.failureText('無法刪除頻道', { message: 'm', code: 'channel_not_found' }).text, '無法刪除頻道：找不到這個頻道，可能已經被刪除。',
    'every other delete failure keeps its lead');

  const h = formsDom({ deleteChannel: async () => { throw Object.assign(new Error('server words'), { code: 'purge_incomplete', status: 500 }); } });
  let changed = 0;
  h.ctx.configure({ message: (...args) => h.messages.push(args), changed: () => { changed++; } });
  const box = Object.assign(fakeEl(), { hidden: true });
  h.node('deleteForm').querySelector = sel => (sel === '[data-form-error]' ? box : null);
  h.node('deletePurge').checked = true;
  h.ctx.deleteChannel('c');
  await h.submit('deleteForm');
  assert.equal(box.hidden, false);
  assert.equal(box.textContent, text);
  assert.equal(h.node('deleteOverlay').classList.contains('open'), true, 'the dialog stays open');
  assert.equal(changed, 1, 'the list refreshes: the channel is gone');
});

test('after a purge that left data behind the delete dialog offers only to close', async () => {
  let deleting;
  const h = formsDom({ config: { title: '體育台' }, deleteChannel: () => deleting() });
  let changed = 0;
  h.ctx.configure({ message: (...args) => h.messages.push(args), changed: () => { changed++; } });
  const box = Object.assign(fakeEl(), { hidden: true });
  h.node('deleteForm').querySelector = sel => (sel === '[data-form-error]' ? box : null);
  const parts = ['deleteHint', 'deleteBody', 'deleteSubmit'].map(id => h.node(id));
  const cancel = h.node('deleteCancel');
  const overlay = h.node('deleteOverlay');
  const closeClick = { closest: sel => (sel === '[data-action="close-delete"]' ? cancel : null) };
  const fail = code => { deleting = async () => { throw Object.assign(new Error('server words'), { code, status: 500 }); }; };

  // Another failure leaves the form as it is.
  fail('export_active');
  h.node('deletePurge').checked = true;
  h.ctx.deleteChannel('a');
  assert.equal(h.node('deleteTitle').textContent, '體育台', 'the dialog names the channel it deletes');
  await h.submit('deleteForm');
  assert.match(box.textContent, /^無法刪除頻道：/);
  assert.deepEqual(parts.map(p => p.hidden), [false, false, false]);
  assert.equal(cancel.textContent, '取消');
  assert.equal(overlay.classList.contains('open'), true);
  h.page.click(closeClick);
  assert.equal(overlay.classList.contains('open'), false);

  // The purge that left data behind: the channel is gone, only closing is left.
  fail('purge_incomplete');
  h.node('deletePurge').checked = true;
  h.ctx.deleteChannel('b');
  h.page.document.activeElement = h.node('deleteSubmit');
  await h.submit('deleteForm');
  assert.equal(box.textContent.startsWith('頻道已刪除'), true);
  assert.deepEqual(parts.map(p => p.hidden), [true, true, true], 'hint, purge box with its warning, and the submit button');
  assert.equal(cancel.textContent, '關閉');
  assert.equal(h.page.document.activeElement, cancel, 'the button that is left has focus');
  assert.equal(overlay.classList.contains('open'), true);
  assert.equal(changed, 2, 'the list refreshes for both failures');
  let sent = 0;
  deleting = async () => { sent++; };
  await h.submit('deleteForm');
  assert.equal(overlay.classList.contains('open'), true);
  h.page.click(closeClick);
  assert.equal(overlay.classList.contains('open'), false, 'the button closes the dialog');
  assert.equal(sent, 0, 'and sends no request');

  // The × button closes it too, and another channel gets the normal form.
  fail('purge_incomplete');
  h.ctx.deleteChannel('c');
  await h.submit('deleteForm');
  h.page.click(closeClick);
  assert.equal(overlay.classList.contains('open'), false);
  h.ctx.deleteChannel('d');
  assert.deepEqual(parts.map(p => p.hidden), [false, false, false]);
  assert.equal(cancel.textContent, '取消');
  assert.equal(h.node('deletePurge').checked, false);
});

test('errors and Export reasons say what the operator can do', () => {
  for (const [code, text] of [
    ['channel_not_running', '這個頻道沒有在執行，請先按「啟動」。'],
    ['wrong_mode', '頻道現在不能做這個操作（例如正在轉成 VOD 時不能停止），請等目前的工作結束後再試。'],
    ['export_runner_closed', 'gateway 正在關閉，無法處理匯出。請等 gateway 重新啟動後再試。'],
  ]) assert.equal(fmt.failureText('', { code }).text, text, code);
  for (const [code, text] of [
    ['not_vod', '頻道還不是 VOD，要先轉成 VOD 才能匯出'],
    ['channel_not_running', '頻道沒有在執行，請先啟動'],
    ['rep_unknown', '找不到所選的軌道，請重新選擇'],
    ['rep_missing_in_period', '所選的軌道不在這個時段內，請改選另一個'],
    ['rep_ambiguous', '這個頻道有重複的軌道 ID，無法匯出'],
    ['missing_key', '缺少解密金鑰，請先在頻道的「解密金鑰」新增'],
    ['passthrough_encrypted', '這個頻道維持加密，內容無法匯出'],
    ['discontinuity_mismatch', '影像與音訊中斷的位置不一致，無法接成一個檔案'],
    ['disk_insufficient', '磁碟可用空間不足，請先刪除不需要的匯出檔或資料'],
    ['holes', '所選軌道缺少片段，可以勾選「仍要匯出」略過'],
    ['unsupported_scheme', '不支援的加密方式'],
  ]) assert.equal(fmt.reasonText({ code }).text, text, `reason ${code}`);
  for (const [code, text] of [
    ['disk_full', '磁碟已滿，請釋出空間後重新匯出'],
    ['gateway_restarted', 'gateway 重新啟動，匯出中斷，請重新匯出'],
    ['file_missing', '匯出檔已經不在磁碟上，請重新匯出'],
    ['channel_stopped', '頻道在匯出途中停止，請啟動後重新匯出'],
    ['io_error', '讀寫磁碟時發生錯誤，請檢查磁碟後重新匯出'],
    ['timeline_regression', '片段的時間倒退，無法接成一個檔案'],
    ['missing_key', '缺少解密金鑰，請先在頻道的「解密金鑰」新增'],
    ['internal', 'gateway 內部錯誤，請查看 gateway 的記錄'],
    ['malformed_media', '媒體片段格式損毀，無法讀取'],
  ]) assert.equal(fmt.exportErrorText({ code }).text, text, `failure ${code}`);
});

test('saving an edit of a stopped channel does not say it was restarted or applied live', async () => {
  for (const [stopped, want] of [
    [true, '已儲存（頻道仍然停止，按「啟動」才會開始執行）'],
    [false, '已儲存（即時套用，未中斷）'],
  ]) {
    const h = formsDom({ channel: { status: { running: !stopped, stopped } }, config: { source_type: 'hls', key_mode: 'passthrough', source_url: 'https://origin.example/x.m3u8' } });
    h.ctx.openEdit('a');
    const saved = h.submit('editForm');
    h.calls[0].resolve({ id: 'a', restarted: false });
    await saved;
    assert.deepEqual(h.messages.at(-1), [want, 'ok']);
  }
});

// ── History ─────────────────────────────────────────────────────────────────

test('the form offers all, limited and window, with the limits under limited alone', () => {
  const html = pageHTML();
  const fields = templateHTML(html, 'channelFieldsTpl');
  assert.equal(/name="keep_all_segments"/.test(html), false, 'the retired checkbox is gone');
  const select = fields.match(/<select name="history"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(select, 'a history select');
  const options = [...select[1].matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(options, [['all', '全部保留'], ['limited', '有上限'], ['window', '只保留直播視窗']], 'no inherit option in the template');
  const limits = fields.match(/data-role="history-limits"[^>]*>([\s\S]*?)<span class="hint">([^<]*)<\/span>/);
  assert.ok(limits, 'a limits block');
  assert.match(limits[1], /<label><span>最長保存時間<\/span>[\s\S]*name="history_max_age"[^>]*placeholder="例如 168h"/);
  assert.match(limits[1], /<label><span>容量上限<\/span>[\s\S]*name="history_max_bytes"[^>]*placeholder="例如 500 GiB"/);
  assert.equal(limits[2], '超過保存時間或容量（先到者為準）的舊片段會被刪除；直播視窗內的片段一律保留。');
  assert.match(fields, /data-role="history-limits" hidden/, 'hidden until limited is chosen');
});

test('a size typed with or without a space is sent to the server without one, and an error says it with one', () => {
  const body = size => channelForm.channelBody({ source_type: 'dash', key_mode: 'passthrough', history: 'limited', history_max_age: '168h', history_max_bytes: size, fetch_headers: [], license_headers: [] });
  for (const [typed, sent] of [['500GiB', '500GiB'], ['500 GiB', '500GiB'], [' 500  GiB ', '500GiB'], ['0 B', '0B'], ['', undefined], ['500 GB', '500 GB'], ['five GiB', 'five GiB']]) {
    assert.equal(body(typed).history_max_bytes, sent, JSON.stringify(typed));
  }
  assert.equal(body('500 GiB').history_max_age, '168h', 'the age is not touched');
  assert.equal(channelForm.restartFields(['history_max_bytes'], { history: 'limited', history_max_bytes: '500GiB' }, { history: 'limited', history_max_age: '', history_max_bytes: '500 GiB' }).length, 0, 'the same size with a space is no change');
  const text = fmt.failureText('無法儲存', { field: 'history_max_bytes', code: 'invalid_value' }).text;
  assert.match(text, /請用 500 GiB、100 MiB 這樣的大小/);
  // The age's example has no space: a duration has none.
  assert.match(fmt.failureText('', { field: 'history_max_age', code: 'invalid_value' }).text, /168h、90m/);
});

test('the history limits are shown and sent for limited alone', () => {
  const show = history => channelForm.fieldVisibility({ source_type: 'dash', key_mode: 'passthrough', history })['history-limits'];
  assert.deepEqual(['', 'all', 'window', 'limited'].map(show), [false, false, false, true]);

  const body = (history, prefix = 'add') => plain(channelForm.channelBody({
    source_type: 'dash', source_url: 'https://o.example/x', history,
    history_max_age: '168h', history_max_bytes: '500GiB', fetch_headers: [], license_headers: [],
  }, prefix === 'edit' ? {} : null));
  for (const prefix of ['add', 'edit']) {
    for (const history of ['', 'all', 'window']) {
      const b = body(history, prefix);
      assert.equal('history_max_age' in b || 'history_max_bytes' in b, false, `${prefix} ${history || 'inherit'}: hidden limits were sent`);
    }
    const limited = body('limited', prefix);
    assert.deepEqual([limited.history, limited.history_max_age, limited.history_max_bytes], ['limited', '168h', '500GiB']);
  }
  // An edit names an inherited history with an empty one, so that it can go back.
  assert.equal(body('', 'edit').history, '');
  assert.equal('history' in body('', 'add'), false, 'an add leaves inherit out');
});

test('the edit form fills and shows the history fields, and only a changed history restarts', () => {
  const h = formsDom({
    config: { title: 'T', history: 'limited', history_max_age: '168h' },
    channel: { restart_fields: ['history', 'history_max_age', 'history_max_bytes'] },
  });
  const form = h.node('editForm'), limits = h.node('editHistoryLimits'), note = h.node('editRestartNote');
  h.ctx.openEdit('a');
  assert.deepEqual([form.elements.history.value, form.elements.history_max_age.value, form.elements.history_max_bytes.value], ['limited', '168h', '']);
  assert.equal(limits.hidden, false, 'limited shows its limits');
  assert.deepEqual([form.elements.history_max_age.disabled, form.elements.history_max_bytes.disabled], [false, false]);
  assert.equal(note.hidden, true, 'a config that leaves a limit out matches an empty input');

  form.elements.history.value = 'window';
  form.listeners.change();
  h.node('editHistory').listeners.change();
  assert.equal(limits.hidden, true);
  assert.deepEqual([form.elements.history_max_age.disabled, form.elements.history_max_bytes.disabled], [true, true], 'hidden limits are disabled, so the form does not send them');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /保留多少歷史.*已變更/);
  h.ctx.closeEdit();

  const inherits = formsDom({ config: { title: 'T' }, channel: { restart_fields: ['history'] } });
  inherits.ctx.openEdit('a');
  assert.equal(inherits.node('editForm').elements.history.value, '');
  assert.equal(inherits.node('editHistoryLimits').hidden, true);
  assert.equal(inherits.node('editRestartNote').hidden, true, 'no history in the config is the empty choice');
});

test('shownHistory: the option and limits a form shows, the default spelled as the config has it', () => {
  const show = (cfg, def) => plain(channelForm.shownHistory(cfg, def));
  const none = { history: '', history_max_age: '', history_max_bytes: '' };
  assert.deepEqual(show(null, null), none, 'a default not known: the fallback, which sends nothing');
  assert.deepEqual(show(null, { history: '' }), none, 'a default with no mode is not known either');
  assert.deepEqual(show(null, { history: 'all', history_max_age: '', history_max_bytes: '' }), { ...none, history: 'all' });
  assert.deepEqual(show(null, { history: 'window' }), { ...none, history: 'window' });
  assert.deepEqual(show(null, { history: 'limited', history_max_age: '168h', history_max_bytes: '500GiB' }),
    { history: 'limited', history_max_age: '168h', history_max_bytes: '500GiB' });
  assert.deepEqual(show(null, { history: 'limited', history_max_age: '90m', history_max_bytes: '' }),
    { history: 'limited', history_max_age: '90m', history_max_bytes: '' });
  assert.deepEqual(show(null, { history: 'limited', history_max_age: '', history_max_bytes: '1536MiB' }),
    { history: 'limited', history_max_age: '', history_max_bytes: '1536MiB' });
  // An inheriting channel shows the default; a channel with its own setting shows that, whatever the default is.
  const own = { history: 'limited', history_max_age: '2h' };
  assert.deepEqual(show({ title: 'T' }, { history: 'window' }), { ...none, history: 'window' });
  assert.deepEqual(show({ title: 'T' }, null), none);
  assert.deepEqual(show(own, { history: 'window' }), { history: 'limited', history_max_age: '2h', history_max_bytes: '' });
  assert.deepEqual(show({ history: 'all' }, { history: 'limited', history_max_age: '1h' }), { ...none, history: 'all' }, 'an own mode owns its limits: none of the default\'s');
});

test('the detail says what history the channel runs under, one limit alone shown alone', () => {
  const line = history => view(diskStatus({ history })).historyLine;
  assert.deepEqual(line({ mode: 'all' }), { text: '全部保留' });
  assert.deepEqual(line({ mode: 'window' }), { text: '只保留直播視窗' });
  assert.deepEqual(line({ mode: 'limited', max_age_seconds: 7 * 86400, max_bytes: 500 * 2 ** 30 }), { text: '上限 7 天 · 500 GiB' });
  assert.deepEqual(line({ mode: 'limited', max_age_seconds: 7 * 86400 }), { text: '上限 7 天' });
  assert.deepEqual(line({ mode: 'limited', max_bytes: 500 * 2 ** 30 }), { text: '上限 500 GiB' });
  assert.deepEqual(line({ mode: 'limited', max_age_seconds: 5400 }), { text: '上限 1 小時 30 分' });
  assert.deepEqual(view(diskStatus()).historyLine, { text: '' }, 'a status without history writes nothing');

  const html = pageHTML();
  assert.match(templateHTML(html, 'channelItemTpl'), /歷史保留<\/span>\s*<span data-f="historyLine">/);
});

test('the restart preview and the error band label the history fields', () => {
  assert.deepEqual(['history', 'history_max_age', 'history_max_bytes'].map(channelForm.fieldLabel), ['保留多少歷史', '最長保存時間', '容量上限']);
  for (const [field, code] of [['history', 'invalid_value'], ['history', 'required'], ['history_max_age', 'invalid_value'],
    ['history_max_age', 'not_applicable'], ['history_max_bytes', 'invalid_value'], ['history_max_bytes', 'not_applicable']]) {
    const e = channelForm.fieldError({ message: 'server words', code, field }, '無法儲存');
    assert.equal(e.field, field);
    assert.notEqual(e.note, 'server words', `${field}/${code} reads as text`);
    assert.match(e.named, new RegExp(`請修正「${channelForm.fieldLabel(field)}」`));
  }
});

// ── History confirmations ──────────────────────────────────────────────────

const H = (history = '', history_max_age = '', history_max_bytes = '') => ({ history, history_max_age, history_max_bytes });
const DEF_ALL = H('all'), DEF_LIMITED = H('limited', '168h', '500GiB');
const LIMITED_BODY = '「保留多少歷史」改為「有上限」：頻道重新啟動後，約一分鐘內就會刪除超過上限的舊片段。';
const LOWERED_BODY = '降低上限：頻道重新啟動後，約一分鐘內就會刪除超過新上限的舊片段。';
const WINDOW_BODY = '「保留多少歷史」改為「只保留直播視窗」：頻道重新啟動後，一存入新片段就會刪除直播視窗以外的舊片段。';
const LIMITED_WARNING = '刪除後無法復原。直播視窗內的片段、金鑰與 Export 不會刪除。';
const WINDOW_WARNING = '刪除後無法復原。金鑰與 Export 不會刪除。';

test('historyConfirm asks only when the resolved history comes to delete more', () => {
  const cases = [
    // [what, old, next, def, cleanup, asks: null | 'limited' | 'lowered' | 'window']
    ['all to limited', H('all'), H('limited', '1h'), DEF_ALL, 'disabled', 'limited'],
    ['zero limits under all are no limit', H('all', '0', '0'), H('all'), DEF_ALL, 'disabled', null],
    ['zero limits under window to all', H('window', '0s', '0B'), H('all', '0'), DEF_ALL, 'on_expire', null],
    ['window to limited', H('window'), H('limited', '1h'), DEF_ALL, 'disabled', 'limited'],
    ['window to limited, on_expire', H('window'), H('limited', '', '1GiB'), DEF_ALL, 'on_expire', 'limited'],
    ['inherit (all) to limited', H(), H('limited', '1h'), DEF_ALL, 'disabled', 'limited'],
    ['inherit (window) to limited', H(), H('limited', '1h'), H('window'), 'disabled', 'limited'],
    ['all to inherit, where the default is limited', H('all'), H(), DEF_LIMITED, 'disabled', 'limited'],
    ['window to inherit, where the default is limited', H('window'), H(), DEF_LIMITED, 'on_expire', 'limited'],
    ['inherit, where the default is limited, to a lower limit', H(), H('limited', '24h', '500GiB'), DEF_LIMITED, 'disabled', 'lowered'],
    ['inherit, where the default is limited, to a lower size', H(), H('limited', '168h', '100GiB'), DEF_LIMITED, 'disabled', 'lowered'],
    ['inherit (all) to explicit limited: the default does not lend its limits', H(), H('limited', '1h'), DEF_ALL, 'disabled', 'limited'],

    ['limit added: a size beside the age', H('limited', '168h'), H('limited', '168h', '500GiB'), DEF_ALL, 'disabled', 'lowered'],
    ['limit added: an age beside the size', H('limited', '', '1GiB'), H('limited', '1h', '1GiB'), DEF_ALL, 'disabled', 'lowered'],
    ['age lowered', H('limited', '168h'), H('limited', '24h'), DEF_ALL, 'disabled', 'lowered'],
    ['age lowered across spellings', H('limited', '1h'), H('limited', '30m'), DEF_ALL, 'disabled', 'lowered'],
    ['age lowered, compound', H('limited', '2h'), H('limited', '1h30m'), DEF_ALL, 'disabled', 'lowered'],
    ['size lowered', H('limited', '', '500GiB'), H('limited', '', '400GiB'), DEF_ALL, 'disabled', 'lowered'],
    ['size lowered across units', H('limited', '', '1GiB'), H('limited', '', '1000MiB'), DEF_ALL, 'disabled', 'lowered'],
    ['one limit lowered while the other is removed', H('limited', '2h', '1GiB'), H('limited', '1h', ''), DEF_ALL, 'disabled', 'lowered'],
    ['an age swapped for a size', H('limited', '1h'), H('limited', '', '1GiB'), DEF_ALL, 'disabled', 'lowered'],
    ['all to window, on_expire', H('all'), H('window'), DEF_ALL, 'on_expire', 'window'],
    ['limited to window, on_expire', H('limited', '1h'), H('window'), DEF_ALL, 'on_expire', 'window'],
    ['inherit (all) to window, on_expire', H(), H('window'), DEF_ALL, 'on_expire', 'window'],
    ['window to inherit, where the default is all: nothing resolved changes', H('window'), H(), DEF_ALL, 'on_expire', null],
    ['all to window, cleanup unknown asks on the safe side', H('all'), H('window'), DEF_ALL, undefined, 'window'],
    ['all to window, no default known yet', H('all'), H('window'), null, 'on_expire', 'window'],

    // Nothing more is deleted.
    ['unchanged', H('limited', '1h', '1GiB'), H('limited', '1h', '1GiB'), DEF_ALL, 'on_expire', null],
    ['unchanged all', H('all'), H('all'), DEF_ALL, 'on_expire', null],
    ['unchanged window', H('window'), H('window'), DEF_ALL, 'on_expire', null],
    ['inherit to the same explicit value (limited)', H(), H('limited', '168h', '500GiB'), DEF_LIMITED, 'on_expire', null],
    ['inherit to the same explicit value, respelled in Go durations', H(), H('limited', '10080m', '512000MiB'), DEF_LIMITED, 'on_expire', null],
    ['explicit to inherit of the same value', H('limited', '168h', '500GiB'), H(), DEF_LIMITED, 'on_expire', null],
    ['inherit to explicit all', H(), H('all'), DEF_ALL, 'on_expire', null],
    ['explicit all to inherit', H('all'), H(), DEF_ALL, 'on_expire', null],
    ['inherit to explicit window', H(), H('window'), H('window'), 'on_expire', null],
    ['explicit window to inherit', H('window'), H(), H('window'), 'on_expire', null],
    ['an unset default reads as all', H(), H('all'), H(''), 'on_expire', null],
    ['limit raised', H('limited', '24h'), H('limited', '168h'), DEF_ALL, 'disabled', null],
    ['size raised across units', H('limited', '', '1GiB'), H('limited', '', '2000MiB'), DEF_ALL, 'disabled', null],
    ['limit removed', H('limited', '24h', '1GiB'), H('limited', '24h'), DEF_ALL, 'disabled', null],
    ['limit respelled: 60m is 1h', H('limited', '60m'), H('limited', '1h'), DEF_ALL, 'disabled', null],
    ['limit respelled: 0 and empty alike', H('limited', '1h', '0'), H('limited', '1h', ''), DEF_ALL, 'disabled', null],
    ['limited to all', H('limited', '1h'), H('all'), DEF_ALL, 'on_expire', null],
    ['window to all', H('window'), H('all'), DEF_ALL, 'on_expire', null],
    ['window under cleanup disabled', H('all'), H('window'), DEF_ALL, 'disabled', null],
    ['limited to window under cleanup disabled', H('limited', '1h'), H('window'), DEF_ALL, 'disabled', null],
    ['hidden limits of a mode that has none are ignored', H('window', '1h', '1GiB'), H('window', '9h', ''), DEF_ALL, 'on_expire', null],
    ['hidden limits left in the form when going to all', H('limited', '1h'), H('all', '1h'), DEF_ALL, 'on_expire', null],

    // What the server's validation answers is not decided here.
    ['an age with a day unit', H('all'), H('limited', '7d'), DEF_ALL, 'on_expire', null],
    ['a negative age', H('all'), H('limited', '-1h'), DEF_ALL, 'on_expire', null],
    ['a size typed with a space is the same size', H('limited', '', '500GiB'), H('limited', '', '500 GiB'), DEF_ALL, 'on_expire', null],
    ['a size typed with a space and lowered', H('limited', '', '500GiB'), H('limited', '', '400 GiB'), DEF_ALL, 'on_expire', 'lowered'],
    ['a size without a unit', H('all'), H('limited', '', '500'), DEF_ALL, 'on_expire', null],
    ['a size in GB', H('all'), H('limited', '', '500GB'), DEF_ALL, 'on_expire', null],
    ['limited with no limit', H('all'), H('limited'), DEF_ALL, 'on_expire', null],
    ['limited with zero limits', H('all'), H('limited', '0', '0'), DEF_ALL, 'on_expire', null],
    ['an unknown mode', H('all'), H('forever'), DEF_ALL, 'on_expire', null],
    ['a stored value that does not parse', H('limited', 'banana'), H('limited', '1h'), DEF_ALL, 'on_expire', null],
    ['a default that does not parse', H(), H('limited', '1h'), H('limited', 'banana'), 'on_expire', null],
  ];
  const wording = { limited: [LIMITED_BODY, LIMITED_WARNING], lowered: [LOWERED_BODY, LIMITED_WARNING], window: [WINDOW_BODY, WINDOW_WARNING] };
  for (const [what, old, next, def, cleanup, asks] of cases) {
    const got = channelForm.historyConfirm(old, next, def, cleanup, { name: '體育台' });
    if (!asks) { assert.equal(got, null, `${what}: no dialog`); continue; }
    assert.deepEqual(plain(got), {
      title: '儲存「體育台」並刪除舊片段？', body: [wording[asks][0]], warning: wording[asks][1],
      confirmLabel: '儲存並刪除', destructive: true,
    }, what);
  }
});

test('historyConfirm says when a VOD edit takes effect', () => {
  const vod = (old, next, def = DEF_ALL, cleanup = 'on_expire') => plain(channelForm.historyConfirm(old, next, def, cleanup, { name: 'V', vod: true }));
  assert.deepEqual(vod(H('all'), H('limited', '1h')).body, ['「保留多少歷史」改為「有上限」：這個設定會在頻道還原成直播後生效，之後約一分鐘內就會刪除超過上限的舊片段。']);
  assert.deepEqual(vod(H('limited', '2h'), H('limited', '1h')).body, ['降低上限：這個設定會在頻道還原成直播後生效，之後約一分鐘內就會刪除超過新上限的舊片段。']);
  assert.deepEqual(vod(H('all'), H('window')).body, ['「保留多少歷史」改為「只保留直播視窗」：這個設定會在頻道還原成直播後生效，之後一存入新片段就會刪除直播視窗以外的舊片段。']);
  const live = plain(channelForm.historyConfirm(H('all'), H('limited', '1h'), DEF_ALL, 'on_expire', { name: 'V' }));
  assert.deepEqual([vod(H('all'), H('limited', '1h')).title, vod(H('all'), H('limited', '1h')).warning, vod(H('all'), H('limited', '1h')).destructive],
    [live.title, live.warning, true], 'only the body differs');
  assert.equal(vod(H('limited', '1h'), H('limited', '2h')), null, 'a VOD asks nothing for what a live channel would not');
});

// An edit form on a channel whose config is cfg, with the gateway's answers in.
function editHistory({ cfg, status, def = DEF_ALL, cleanup = 'on_expire', answer = true }) {
  const asked = [];
  const h = formsDom({
    channel: { status }, confirm: async o => { asked.push(o); return answer; },
    config: { title: '體育台', source_url: 'https://o.example/x.mpd', ...cfg },
    FormData: class { constructor(f) { this.f = f; } entries() { return Object.entries(this.f.elements).filter(([, e]) => !e.disabled && typeof e.value === 'string').map(([k, e]) => [k, e.value]); } },
  });
  h.ctx.setHistoryDefault(named('historyDefault', def), cleanup);
  h.ctx.openEdit('a');
  const form = h.node('editForm');
  // Choosing a history runs the select's change handler, which enables the limits it shows.
  const set = (name, value) => {
    form.elements[name].value = value;
    if (name === 'history') { form.listeners.change(); h.node('editHistory').listeners.change(); }
  };
  return { h, form, asked, set, save: () => h.submit('editForm') };
}

test('saving a history that deletes more asks first; declining sends nothing and keeps the form, confirming sends once', async () => {
  const declined = editHistory({ cfg: { history: 'all' }, answer: false });
  declined.set('history', 'limited'); declined.set('history_max_age', '1h');
  await declined.save();
  assert.equal(declined.asked.length, 1);
  assert.equal(declined.asked[0].title, '儲存「體育台」並刪除舊片段？');
  assert.equal(declined.h.calls.length, 0, 'declined: no request');
  assert.equal(declined.h.node('editOverlay').classList.contains('open'), true, 'the form stays open');
  assert.deepEqual([declined.form.elements.history.value, declined.form.elements.history_max_age.value], ['limited', '1h'], 'with what was typed');
  assert.equal(declined.h.node('editForm').button.disabled, false);

  const confirmed = editHistory({ cfg: { history: 'all' } });
  confirmed.set('history', 'limited'); confirmed.set('history_max_age', '1h');
  const pending = confirmed.save();
  assert.equal(confirmed.asked.length, 1);
  assert.equal(confirmed.h.calls.length, 0, 'nothing is sent while the dialog is open');
  await new Promise(r => setImmediate(r));
  assert.equal(confirmed.h.calls.length, 1, 'confirmed: exactly one request');
  assert.deepEqual([confirmed.h.calls[0].args[0], confirmed.h.calls[0].args[1].history, confirmed.h.calls[0].args[1].history_max_age], ['a', 'limited', '1h']);
  confirmed.h.calls[0].resolve({ restarted: true, restart_fields: ['history'] }); await pending;
  assert.equal(confirmed.h.calls.length, 1);
  assert.equal(confirmed.h.node('editOverlay').classList.contains('open'), false);
});

test('a save asks nothing when no more is deleted, and nothing for a new channel', async () => {
  const quiet = [
    [{ history: 'limited', history_max_age: '1h' }, { history_max_age: '2h' }],
    [{ history: 'limited', history_max_age: '60m' }, { history_max_age: '1h' }],
    [{ history: 'limited', history_max_age: '1h' }, { history: 'all' }],
    [{ history: 'all' }, { history: 'all', title: 'x' }],
  ];
  for (const [cfg, edit] of quiet) {
    const t = editHistory({ cfg });
    Object.entries(edit).forEach(([k, v]) => t.set(k, v));
    const p = t.save();
    assert.equal(t.asked.length, 0, JSON.stringify(edit));
    assert.equal(t.h.calls.length, 1, 'the request goes at once');
    t.h.calls[0].resolve({}); await p;
  }
  // Under cleanup disabled, window deletes nothing.
  const disabled = editHistory({ cfg: { history: 'all' }, cleanup: 'disabled' });
  disabled.set('history', 'window');
  const p = disabled.save();
  assert.deepEqual([disabled.asked.length, disabled.h.calls.length], [0, 1]);
  disabled.h.calls[0].resolve({}); await p;

  // The add form is not asked: a new channel has nothing to delete (R5).
  const asked = [];
  const h = formsDom({
    FormData: class { entries() { return [['title', 't'], ['history', 'limited'], ['history_max_age', '1h']]; } },
    confirm: async o => { asked.push(o); return false; },
  });
  h.ctx.setHistoryDefault(named('historyDefault', DEF_ALL), 'on_expire');
  h.ctx.openAdd();
  const add = h.submit('addForm');
  assert.deepEqual([asked.length, h.calls.length], [0, 1]);
  h.calls[0].resolve({ id: 'n' }); await add;
});

test('a VOD edit asks with the wording of a restore, a live one with the live wording', async () => {
  // Stopped or running: a stopped channel has no mode, its config says it is a VOD.
  for (const status of [{ running: true, mode: 'vod' }, { running: false, stopped: true }]) {
    const vod = editHistory({ cfg: { history: 'all', is_vod: true }, status, answer: false });
    vod.set('history', 'window');
    await vod.save();
    assert.deepEqual(plain(vod.asked[0].body), ['「保留多少歷史」改為「只保留直播視窗」：這個設定會在頻道還原成直播後生效，之後一存入新片段就會刪除直播視窗以外的舊片段。']);
  }
  const live = editHistory({ cfg: { history: 'all' }, status: { running: true, mode: 'live' }, answer: false });
  live.set('history', 'window');
  await live.save();
  assert.deepEqual(plain(live.asked[0].body), [WINDOW_BODY]);
});

test('the detail says what a limited channel has trimmed, and when it is over its limit', () => {
  const lines = history => { const r = view(diskStatus({ history })); return [r.historyTrimmed, r.historyOver]; };
  const HIDDEN = { hidden: true, text: '' };
  assert.deepEqual(lines({ mode: 'limited', max_age_seconds: 3600, trimmed_files: 1234, trimmed_bytes: 5 * 2 ** 30 }),
    [{ hidden: false, text: '已刪除 1,234 個舊片段（5.0 GiB）' }, HIDDEN]);
  assert.deepEqual(lines({ mode: 'limited', max_bytes: 2 ** 30, over_limit: true }),
    [HIDDEN, { hidden: false, text: '容量超過上限，直播視窗內的片段不會刪除' }]);
  assert.deepEqual(lines({ mode: 'limited', max_bytes: 2 ** 30, trimmed_files: 3, trimmed_bytes: 300, over_limit: true }).map(r => r.hidden), [false, false]);
  assert.deepEqual(lines({ mode: 'limited', max_bytes: 2 ** 30, trimmed_files: 0, trimmed_bytes: 0 }), [HIDDEN, HIDDEN], 'zero counters show nothing');
  assert.deepEqual(lines({ mode: 'limited', max_bytes: 2 ** 30 }), [HIDDEN, HIDDEN], 'no counters yet');
  for (const mode of ['all', 'window']) {
    assert.deepEqual(lines({ mode, trimmed_files: 9, trimmed_bytes: 9, over_limit: true }), [HIDDEN, HIDDEN], `${mode} shows neither`);
  }
  assert.deepEqual(view(diskStatus()).historyTrimmed, HIDDEN, 'a status without history');
  assert.deepEqual(view(diskStatus()).historyOver, HIDDEN);

  const html = pageHTML();
  assert.match(templateHTML(html, 'channelItemTpl'), /data-f="historyTrimmed"[^>]*>.*\n\s*<\/div>\s*<p class="note warn" data-f="historyOver"/);
});

// What the forms submit: every enabled text control, as FormData gives them.
const ELEMENT_FORM_DATA = class {
  constructor(f) { this.f = f; }
  entries() { return Object.entries(this.f.elements).filter(([, e]) => !e.disabled && typeof e.value === 'string').map(([k, e]) => [k, e.value]); }
};
const historyOfForm = (h, prefix) => {
  const el = h.node(`${prefix}Form`).elements;
  return [el.history.value, el.history_max_age.value, el.history_max_bytes.value];
};
const optionValues = (h, prefix) => h.node(`${prefix}History`).options.map(o => o.value);
// An add form for a gateway whose default is def (null: the disk answer is not in), opened.
function addHistory(def) {
  const h = formsDom({ FormData: ELEMENT_FORM_DATA });
  if (def) h.ctx.setHistoryDefault(named('historyDefault', def), 'disabled');
  h.ctx.openAdd();
  h.node('addForm').elements.title.value = 'T';
  const choose = (name, value) => {
    h.node('addForm').elements[name].value = value;
    if (name === 'history') h.node('addHistory').listeners.change();
    else h.node('addHistoryLimits').listeners.input();
  };
  return { h, choose, body: () => plain(h.calls.at(-1).args[0]) };
}

test('the add form starts on the explicit option the gateway default amounts to, and sends it', () => {
  const cases = [
    [DEF_ALL, ['all', '', ''], true],
    [DEF_LIMITED, ['limited', '168h', '500GiB'], false],
    [H('limited', '90m'), ['limited', '90m', ''], false],
    [H('limited', '', '1536MiB'), ['limited', '', '1536MiB'], false],
    [H('window'), ['window', '', ''], true],
  ];
  for (const [def, want, hidden] of cases) {
    const { h, body } = addHistory(def);
    const name = JSON.stringify(def);
    assert.deepEqual(historyOfForm(h, 'add'), want, name);
    assert.equal(h.node('addHistoryLimits').hidden, hidden, `${name}: limits shown for limited alone`);
    assert.deepEqual(optionValues(h, 'add'), ['all', 'limited', 'window'], `${name}: no inherit option once the default is known`);
    h.submit('addForm');
    const sent = body();
    assert.deepEqual([sent.history, sent.history_max_age, sent.history_max_bytes], want.map(v => v || undefined), `${name}: the body names the choice`);
  }
});

test('an add form opened before the gateway default is known offers the fallback, then follows the default until the operator chooses', () => {
  const { h, choose, body } = addHistory(null);
  assert.deepEqual(optionValues(h, 'add'), ['', 'all', 'limited', 'window']);
  assert.equal(h.node('addHistory').options[0].textContent, '依 gateway 預設');
  assert.deepEqual(historyOfForm(h, 'add'), ['', '', ''], 'it claims no mode');
  h.submit('addForm');
  assert.equal('history' in body(), false, 'and sends none');
  h.calls[0].reject(new Error('offline'));

  h.ctx.setHistoryDefault(named('historyDefault', DEF_LIMITED), 'disabled');
  assert.deepEqual(historyOfForm(h, 'add'), ['limited', '168h', '500GiB'], 'untouched: the default arrives into the form');
  assert.deepEqual(optionValues(h, 'add'), ['all', 'limited', 'window'], 'and the fallback goes');
  assert.equal(h.node('addHistoryLimits').hidden, false);

  // An operator who chose keeps the choice; only the fallback goes.
  const chosen = addHistory(null);
  chosen.choose('history', 'window');
  chosen.h.ctx.setHistoryDefault(named('historyDefault', DEF_LIMITED), 'disabled');
  assert.deepEqual(historyOfForm(chosen.h, 'add'), ['window', '', '']);
  assert.deepEqual(optionValues(chosen.h, 'add'), ['all', 'limited', 'window']);
  // One who went back to the fallback has chosen nothing.
  const back = addHistory(null);
  back.choose('history', 'window'); back.choose('history', '');
  back.h.ctx.setHistoryDefault(named('historyDefault', DEF_ALL), 'disabled');
  assert.deepEqual(historyOfForm(back.h, 'add'), ['all', '', '']);
  const typed = addHistory(null);
  typed.choose('history', 'limited'); typed.choose('history_max_age', '2h');
  typed.h.ctx.setHistoryDefault(named('historyDefault', DEF_ALL), 'disabled');
  assert.deepEqual(historyOfForm(typed.h, 'add'), ['limited', '2h', '']);
  // Same mode as the default, limits typed over its: the typing stays.
  const retyped = addHistory(DEF_LIMITED);
  retyped.choose('history_max_age', '3h');
  retyped.h.ctx.setHistoryDefault(named('historyDefault', DEF_LIMITED), 'disabled');
  assert.deepEqual(historyOfForm(retyped.h, 'add'), ['limited', '3h', '500GiB'], 'a limit typed counts as choosing');
});

test('a kept add draft keeps its choice across a refresh of the default; a created channel starts the next form from the default', async () => {
  const { h, choose } = addHistory(DEF_ALL);
  choose('history', 'limited'); choose('history_max_age', '2h');
  h.ctx.closeAdd();
  h.ctx.openAdd();
  assert.deepEqual(historyOfForm(h, 'add'), ['limited', '2h', ''], 'the draft');
  h.ctx.setHistoryDefault(named('historyDefault', H('window')), 'disabled');
  assert.deepEqual(historyOfForm(h, 'add'), ['limited', '2h', ''], 'a refresh of the default does not overwrite it');
  assert.equal(h.node('addHistoryLimits').hidden, false);

  const p = h.submit('addForm');
  h.calls[0].resolve({ id: 'n', title: 'T' }); await p;
  assert.deepEqual(historyOfForm(h, 'add'), ['window', '', ''], 'after a create the next form starts from the default');
  assert.equal(h.node('addHistoryLimits').hidden, true);
  assert.deepEqual([h.node('addForm').elements.history_max_age.disabled, h.node('addForm').elements.history_max_bytes.disabled], [true, true]);
});

test('the edit form of an inheriting channel shows what is in effect, and an untouched save asks nothing and sends it explicitly', async () => {
  for (const [def, want] of [[DEF_ALL, ['all', '', '']], [DEF_LIMITED, ['limited', '168h', '500GiB']], [H('limited', '90m'), ['limited', '90m', '']], [H('window'), ['window', '', '']]]) {
    const t = editHistory({ cfg: {}, def });
    const name = JSON.stringify(def);
    assert.deepEqual(historyOfForm(t.h, 'edit'), want, name);
    assert.equal(t.h.node('editHistoryLimits').hidden, want[0] !== 'limited', name);
    assert.equal(t.h.node('editRestartNote').hidden, true, `${name}: no restart for what is in effect already`);
    assert.deepEqual(optionValues(t.h, 'edit'), ['all', 'limited', 'window'], name);
    const p = t.save();
    assert.equal(t.asked.length, 0, `${name}: no confirmation`);
    assert.equal(t.h.calls.length, 1, 'the request goes at once');
    const sent = plain(t.h.calls[0].args[1]);
    assert.deepEqual([sent.history, sent.history_max_age || '', sent.history_max_bytes || ''], want, `${name}: saved explicitly`);
    t.h.calls[0].resolve({}); await p;
  }
  // Changing the mode still asks, as for an explicit channel.
  const t = editHistory({ cfg: {}, def: DEF_ALL, answer: false });
  t.set('history', 'limited'); t.set('history_max_age', '1h');
  await t.save();
  assert.equal(t.asked.length, 1);
  assert.equal(t.asked[0].title, '儲存「體育台」並刪除舊片段？');
  // A channel with its own setting shows it, whatever the default is.
  const own = editHistory({ cfg: { history: 'window' }, def: DEF_LIMITED });
  assert.deepEqual(historyOfForm(own.h, 'edit'), ['window', '', '']);
  const lim = editHistory({ cfg: { history: 'limited', history_max_bytes: '1GiB' }, def: DEF_ALL });
  assert.deepEqual(historyOfForm(lim.h, 'edit'), ['limited', '', '1GiB']);
});

test('an edit form opened before the default is known keeps the fallback and sends no mode, then shows the default once it arrives', async () => {
  const h = formsDom({ config: { title: 'T' }, FormData: ELEMENT_FORM_DATA });
  h.ctx.openEdit('a');
  assert.deepEqual(optionValues(h, 'edit'), ['', 'all', 'limited', 'window']);
  assert.deepEqual(historyOfForm(h, 'edit'), ['', '', '']);
  h.ctx.setHistoryDefault(named('historyDefault', DEF_LIMITED), 'disabled');
  assert.deepEqual(historyOfForm(h, 'edit'), ['limited', '168h', '500GiB']);
  assert.equal(h.node('editHistoryLimits').hidden, false);
  assert.deepEqual(optionValues(h, 'edit'), ['all', 'limited', 'window']);
  assert.equal(h.node('editRestartNote').hidden, true);
  h.ctx.closeEdit();

  // Chosen before the answer: the choice stays.
  const c = formsDom({ config: { title: 'T' }, FormData: ELEMENT_FORM_DATA });
  c.ctx.openEdit('a');
  c.node('editForm').elements.history.value = 'window';
  c.node('editHistory').listeners.change();
  c.ctx.setHistoryDefault(named('historyDefault', DEF_LIMITED), 'disabled');
  assert.deepEqual(historyOfForm(c, 'edit'), ['window', '', '']);
  assert.deepEqual(optionValues(c, 'edit'), ['all', 'limited', 'window']);

  // Saved before the answer: nothing is claimed.
  const s = formsDom({ config: { title: 'T' }, FormData: ELEMENT_FORM_DATA });
  s.ctx.openEdit('a');
  const p = s.submit('editForm');
  assert.equal(plain(s.calls[0].args[1]).history, '', 'inherit, as before');
  s.calls[0].resolve({}); await p;
});

test('the touched flag is cleared when the next edit form opens and after a create, so a changed default reaches them', async () => {
  // With the default unknown the select reads empty and a late default fills it
  // whatever the flag says, so the flag shows only when the default changes
  // under a form that holds a value.
  const all = named('historyDefault', DEF_ALL), limited = named('historyDefault', DEF_LIMITED);
  const h = formsDom({ config: { title: 'T' }, FormData: ELEMENT_FORM_DATA });
  h.ctx.setHistoryDefault(all, 'disabled');
  h.ctx.openEdit('a');
  h.node('editForm').elements.history.value = 'window';
  h.node('editHistory').listeners.change(); // A is touched
  h.ctx.closeEdit();
  h.ctx.openEdit('b'); // inheriting too, nothing touched
  assert.deepEqual(historyOfForm(h, 'edit'), ['all', '', '']);
  h.ctx.setHistoryDefault(limited, 'disabled');
  assert.deepEqual(historyOfForm(h, 'edit'), ['limited', '168h', '500GiB'], 'B is not treated as touched');
  h.ctx.closeEdit();

  // The add form: chosen and created, then the default changes under the fresh form.
  const a = addHistory(DEF_ALL);
  a.choose('history', 'window');
  const p = a.h.submit('addForm');
  a.h.calls[0].resolve({ id: 'n', title: 'T' }); await p;
  assert.deepEqual(historyOfForm(a.h, 'add'), ['all', '', '']);
  a.h.ctx.setHistoryDefault(limited, 'disabled');
  assert.deepEqual(historyOfForm(a.h, 'add'), ['limited', '168h', '500GiB'], 'the new add form is untouched');
});

test('the restart note compares the history as the server does: parsed, and against the default', () => {
  const note = (cfg, edit, def = DEF_ALL) => {
    const h = formsDom({
      config: { title: 'T', ...cfg },
      channel: { restart_fields: ['history', 'history_max_age', 'history_max_bytes'] },
    });
    h.ctx.setHistoryDefault(named('historyDefault', def), 'disabled');
    h.ctx.openEdit('a');
    const form = h.node('editForm');
    Object.entries(edit).forEach(([k, v]) => { form.elements[k].value = v; });
    form.listeners.input();
    const n = h.node('editRestartNote');
    return n.hidden ? null : n.textContent;
  };
  assert.equal(note({ history: 'limited', history_max_age: '60m' }, { history_max_age: '1h' }), null, '60m is 1h');
  assert.equal(note({ history: 'limited', history_max_bytes: '1GiB' }, { history_max_bytes: '1024MiB' }), null, 'sizes parse too');
  assert.equal(note({ history: 'limited', history_max_age: '1h', history_max_bytes: '0' }, { history_max_bytes: '' }), null, '0 and empty alike');
  assert.equal(note({}, { history: 'all' }), null, 'inherit to the default spelled out');
  assert.equal(note({ history: 'all' }, { history: '' }), null, 'and back');
  assert.equal(note({}, { history: 'limited', history_max_age: '168h', history_max_bytes: '500GiB' }, DEF_LIMITED), null, 'inherit to the same limited default');
  assert.equal(note({ history: 'limited', history_max_age: '168h', history_max_bytes: '500GiB' }, { history: '' }, DEF_LIMITED), null);
  assert.match(note({ history: 'limited', history_max_age: '1h' }, { history_max_age: '2h' }), /^儲存後會重啟此頻道（最長保存時間 已變更），播放會短暫中斷。$/);
  assert.match(note({ history: 'limited', history_max_bytes: '1GiB' }, { history_max_bytes: '2GiB' }), /容量上限/);
  assert.match(note({}, { history: 'window' }), /保留多少歷史 已變更/);
  assert.match(note({}, { history: '' }, DEF_ALL) || 'none', /none/);
  assert.match(note({ history: 'all' }, { history: '' }, DEF_LIMITED), /保留多少歷史/, 'inherit that resolves to another mode is a change');
  assert.equal(note({ history: 'all', history_max_age: '0', history_max_bytes: '0' }, { history_max_age: '' }), null, 'a zero limit under all is no limit');
  assert.equal(note({ history: 'all' }, { history_max_age: '0s', history_max_bytes: '0B' }), null, 'and a limit typed under all is hidden, not a change');
  assert.match(note({ history: 'limited', history_max_age: 'banana' }, { history_max_age: '1h' }), /最長保存時間/, 'unparsable falls back to the spellings, as the server does');
});

test('a confirmation paints above the drawers, which the edit form opens it over', () => {
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const z = sel => Number(new RegExp(`${sel.replace(/\./g, '\\.')}\\s*\\{[^}]*z-index:\\s*(\\d+)`).exec(css)?.[1]);
  assert.ok(z('.drawer-overlay.dialog') > z('.drawer-overlay'), 'same height, the drawer after it in the page would cover the question');
  const html = pageHTML();
  assert.match(html, /class="drawer-overlay dialog" id="confirmOverlay"/);
});

test('the very first failed poll replaces the loading placeholder; later ones do not', async () => {
  const h = pollerRig();
  const first = h.poller.start();
  h.requests[0].reject(new Error('HTTP 502')); await first;
  assert.deepEqual(h.outages, [['load-failed', 'gateway 回應異常（HTTP 502）']], 'before anything loaded, the list alone says it');

  const ok = h.fire(5000);
  h.requests[1].resolve(polled); await ok;
  const again = h.fire(2000);
  h.requests[2].reject(new Error('HTTP 502')); await again;
  assert.equal(h.outages.filter(([kind]) => kind === 'load-failed').length, 1, 'once something has loaded, the list stays');
  assert.deepEqual(h.outages.slice(1), [['toast', 'gateway 回應異常（HTTP 502），將持續重試…']], 'and the outage goes to the toast');
});

test('an outage the page has no words for goes to the toast with the server message below it', async () => {
  const h = pollerRig();
  const first = h.poller.start();
  h.requests[0].resolve(polled); await first;
  const again = h.fire(2000);
  h.requests[1].reject(new Error('disk on fire')); await again;
  assert.deepEqual(h.outages, [['toast', '無法取得頻道狀態，將持續重試…', 'disk on fire']]);

  const before = pollerRig();
  const start = before.poller.start();
  before.requests[0].reject(new Error('disk on fire')); await start;
  assert.deepEqual(before.outages, [['load-failed', '無法取得頻道狀態：disk on fire']], 'the empty list has one line for it');
});

test('summary colours appear only above zero', () => {
  const sum = (running, degraded) => dashboard.summaryView({
    total: 2, running, degraded, bytesPerSec: 0, bytes: 0,
    live: 0, ingesting: 0, vod: 0, stopped: 0,
  });
  const idle = sum(0, 0);
  assert.equal(idle.running.hot, false);
  assert.equal(idle['count.degraded'].hot, false);
  const busy = sum(2, 1);
  assert.equal(busy.running.hot, true);
  assert.equal(busy['count.degraded'].hot, true);
});

test('the summary says counts and rate as text, each a figure and its unit, in the unit words the rows use', () => {
  const v = dashboard.summaryView({
    total: 1234, running: 2, degraded: 2, bytesPerSec: 2048, bytes: 1024,
    live: 1, ingesting: 0, vod: 1, stopped: 0,
  });
  assert.deepEqual([v.total.text, v.running.text, v.throughput.text], ['1,234', '2', '2.0 KiB/秒']);
  assert.equal('stored' in v, false, 'the page summary has no 已存: each row has its own');
  assert.equal(v['count.live'].text, '1');
  assert.equal(v['count.stopped'].text, '0');
  const none = dashboard.summaryView({ total: 0, running: 0, degraded: 0, bytesPerSec: 0, bytes: 0, live: 0, ingesting: 0, vod: 0, stopped: 0 });
  assert.equal(none.throughput.text, '—');
});

test('the page leaves validation to the server, labels briefly, and stacks a header row on a phone', () => {
  const dir = `${__dirname}/static/admin`;
  const html = pageHTML(fs.readFileSync(`${dir}/index.html`, 'utf8'));
  // A field the browser checks itself reports in the browser's own bubble;
  // an empty source URL has to read like any other error from the server.
  assert.doesNotMatch(html, /\s(required|pattern|minlength|maxlength)[\s=>]/);
  assert.match(html, /name="source_url"[^>]* aria-required="true"/);
  // A label names its field; what the field does is the hint under it.
  const labels = [...html.matchAll(/<label[^>]*>([^<]*)/g)].map(m => m[1].trim()).filter(Boolean);
  assert.ok(labels.includes('音訊'));
  for (const label of labels) assert.ok(label.length <= 16, `the label ${JSON.stringify(label)} is a sentence`);
  assert.match(html, /id="exportAudio"><\/div>\s*<span class="hint">[^<]*內嵌音訊/);
  // On a phone a header's name has the row to itself.
  const css = fs.readFileSync(`${dir}/admin.css`, 'utf8');
  const phone = css.slice(css.indexOf('@media (max-width: 760px)'), css.indexOf('@media (max-width: 360px)'));
  assert.match(phone, /\.header-row \{ grid-template-columns: minmax\(0, 1fr\) var\(--h-touch\);/);
  assert.match(phone, /\.header-row \.hdr-name \{ grid-column: 1 \/ -1; \}/);
});

test('mounting the fields gives each field and the label that names it the form\'s own id', () => {
  const h = formsDom();
  assert.equal(h.mounts.length, 2, 'the add and the edit form each mount the fields once');
  const [els] = h.mounts;
  const byRole = Object.fromEntries(els['[data-role]'].map(e => [e.dataset.role, e.id]));
  assert.equal(byRole['source-url'], 'addSourceURL');
  for (const label of els['label[data-for]']) {
    assert.equal(label.htmlFor, byRole[label.dataset.for], `the label for ${label.dataset.for}`);
    assert.ok(label.htmlFor.startsWith('add') || label.htmlFor.startsWith('edit'));
  }
  assert.deepEqual(els['label[data-for]'].map(l => l.dataset.for).sort(), ['content-keys', 'source-url', 'title']);
});

test('the add and edit forms ask for the source URL first and the title second, the other fields in their order, and the first field is what an opened drawer focuses', () => {
  const fields = templateHTML(pageHTML(), 'channelFieldsTpl');
  const names = [];
  for (const m of fields.matchAll(/<(?:input|textarea|select)\b[^>]*\bname="(\w+)"/g)) if (!names.includes(m[1])) names.push(m[1]);
  assert.deepEqual(names, ['source_url', 'title', 'source_type', 'key_mode', 'content_keys', 'enable_playready', 'playready_license_url',
    'enable_widevine', 'widevine_license_url', 'forward_client_ip', 'history', 'history_max_age', 'history_max_bytes']);
  // overlay.js focuses the first input that is not a checkbox, in document order.
  const first = [...fields.matchAll(/<input\b[^>]*>/g)].map(m => m[0]).find(tag => !/type="checkbox"/.test(tag));
  assert.match(first, /name="source_url"/);
  assert.match(fs.readFileSync(`${__dirname}/static/admin/js/overlay.js`, 'utf8'), /querySelector\('input:not\(\[type="checkbox"\]\)'\)/);
  // The labels read as they did: the title says it is optional.
  assert.match(fields, /<label data-for="title">標題（選填）<\/label>/);
});

test('every text field, select and progress bar of the page has a name, and a visible label points at its field', () => {
  const html = pageHTML();
  const fieldsTpl = templateHTML(html, 'channelFieldsTpl');
  // The shared fields: a label names the field it has data-for, which forms.js
  // turns into `for` with the id the form's prefix gives that field.
  const roles = new Map([...fieldsTpl.matchAll(/<(input|textarea|select)\b[^>]*\bdata-role="([\w-]+)"/g)].map(m => [m[2], m[1]]));
  const pointed = [...fieldsTpl.matchAll(/<label data-for="([\w-]+)">/g)].map(m => m[1]);
  assert.deepEqual([...pointed].sort(), ['content-keys', 'source-url', 'title']);
  for (const role of pointed) assert.ok(roles.has(role), `a label points at ${role}, which no field of the template has`);
  // Both forms are in one document: no id is shared, and every role has one.
  const add = channelForm.fieldIds('add'), edit = channelForm.fieldIds('edit');
  const allRoles = [...fieldsTpl.matchAll(/data-role="([\w-]+)"/g)].map(m => m[1]);
  for (const role of new Set(allRoles)) assert.ok(add[role] && edit[role] && add[role] !== edit[role], `${role} has an id in each form`);
  assert.equal(new Set([...Object.values(add), ...Object.values(edit)]).size, Object.keys(add).length * 2);
  // No other element of the page already has the id a form stamps.
  const declared = [...html.replace(fieldsTpl, '').matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  for (const id of [...Object.values(add), ...Object.values(edit)]) assert.ok(!declared.includes(id), `${id} is taken`);

  // Every control that is not a checkbox or radio inside its own label has a
  // name: aria-label, a label with for, or a label pointing at it.
  const labelled = new Set([...html.matchAll(/<label[^>]*\bfor="([^"]+)"/g)].map(m => m[1]));
  const nameless = [];
  for (const m of html.matchAll(/<(input|textarea|select|progress)\b([^>]*)>/g)) {
    const attrs = m[2];
    if (/type="(checkbox|radio)"/.test(attrs)) continue;
    const id = (attrs.match(/\bid="([^"]+)"/) || [])[1];
    const role = (attrs.match(/data-role="([\w-]+)"/) || [])[1];
    if (/\baria-label="[^"]+"/.test(attrs) || (id && labelled.has(id)) || (role && pointed.includes(role))) continue;
    nameless.push(m[0]);
  }
  assert.deepEqual(nameless, []);
  // The names are the words the page shows.
  const named = tag => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*aria-label="([^"]+)"`, 'g'))].map(m => m[1]);
  assert.deepEqual(named('progress'), ['進度', '匯出進度']);
  assert.ok(named('input').includes('搜尋標題、URL 或 ID'));
  assert.ok(named('input').includes('PlayReady 授權 URL') && named('input').includes('Widevine 授權 URL'));
  assert.ok(named('input').includes('Header 名稱') && named('input').includes('Header 值'));
  assert.ok(named('textarea').includes('解密金鑰'));
});

test('the options of a disabled segmented control read at 4.5:1 on what is behind them, and still look disabled', () => {
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const tokens = Object.fromEntries([...css.slice(0, css.indexOf('}')).matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\b/gi)].map(m => [m[1], m[2]]));
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => [sel.trim().replace(/\s+/g, ' '), body]);
  // Every declaration that applies to a selector, later ones over earlier ones.
  const decl = (sel, prop) => {
    let value = null;
    for (const [selectors, body] of rules) {
      if (!selectors.split(',').map(x => x.trim()).includes(sel)) continue;
      const m = body.match(new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+)`));
      if (m) value = m[1].trim();
    }
    return value;
  };
  const colour = v => { const m = /^var\((--[\w-]+)\)$/.exec(v || ''); assert.ok(m && tokens[m[1]], `${v} is a token`); return tokens[m[1]]; };
  const lum = hex => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

  const off = '.segmented:has(input:disabled)';
  // The box sits on the drawer, which is opaque; nothing here may be dimmed
  // with opacity, which is what put the text under 4.5:1.
  for (const [sel, body] of rules) if (sel.includes(off)) assert.doesNotMatch(body, /opacity/, `${sel} dims`);
  const drawer = colour(decl('.drawer', 'background'));
  const box = colour(decl(off, 'background'));
  assert.equal(box, drawer, 'the box is flat on the drawer, so the drawer is what is behind an unchosen option');
  const unchosen = colour(decl(`${off} span`, 'color'));
  const chosen = colour(decl(`${off} input:checked + span`, 'color'));
  const chosenBg = colour(decl(`${off} input:checked + span`, 'background'));
  assert.ok(contrast(unchosen, box) >= 4.5, `an unchosen option is ${contrast(unchosen, box).toFixed(2)}:1`);
  assert.ok(contrast(chosen, chosenBg) >= 4.5, `the chosen option is ${contrast(chosen, chosenBg).toFixed(2)}:1`);
  // Still disabled: not the colours of an enabled one, no reaction to the pointer.
  assert.notEqual(unchosen, colour(decl('.segmented span', 'color')));
  assert.notEqual(chosen, colour(decl('.segmented input:checked + span', 'color')));
  assert.notEqual(chosenBg, colour(decl('.segmented input:checked + span', 'background')));
  assert.equal(decl(`${off} label:hover span`, 'color'), decl(`${off} span`, 'color'), 'hover changes nothing');
  assert.equal(decl(`${off} label`, 'cursor'), 'default');
  assert.equal(decl('.segmented input:disabled', 'cursor'), 'default');
});

test('the page words its Chinese with full-width brackets and colons, an em dash for no value and one middle dot', () => {
  const dir = `${__dirname}/static/admin`;
  const files = ['index.html', ...fs.readdirSync(`${dir}/js`, { withFileTypes: true }).filter(e => e.isFile()).map(e => `js/${e.name}`), 'js/i18n/zh-Hant.mjs'];
  const offences = [];
  for (const f of files) {
    let inComment = false;
    fs.readFileSync(`${dir}/${f}`, 'utf8').split('\n').forEach((line, i) => {
      const t = line.trim();
      if (f === 'index.html') {
        if (t.startsWith('<!--') || inComment) { inComment = !t.includes('-->'); return; }
      } else if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
      const text = line.replace(/\$\{[^}]*\}/g, 'X');
      // A missing value is —, never – (an en dash is for a range such as #3–5);
      // the middle dot is · and not ・.
      if (/・|•|∙|‧/.test(text)) offences.push(`${f}:${i + 1} a middle dot other than ·`);
      if (/–/.test(text.replace('`#X–X`', ''))) offences.push(`${f}:${i + 1} an en dash`);
      // ASCII brackets and colons that belong to a Chinese sentence. What is not
      // a sentence of ours stays ASCII: the key format kid:key, a URL scheme.
      const ascii = text.replace(/kid:key/g, 'KIDKEY').replace(/https?:\/\//g, 'URL');
      if (/[一-鿿][^'"`<>]{0,25}[():,;]|[():,;][^'"`<>]{0,25}[一-鿿]/.test(ascii)) offences.push(`${f}:${i + 1} ASCII punctuation in Chinese: ${t.slice(0, 80)}`);
    });
  }
  assert.deepEqual(offences, []);
  // The summary's placeholders are the em dash, as a row's missing figure is.
  const html = fs.readFileSync(`${dir}/index.html`, 'utf8');
  assert.equal([...html.matchAll(/<ul class="summary"[^>]*>([\s\S]*?)<\/ul>/g)][0][1].match(/>—<\/span>/g).length, 5);
  });

test('the page has a place for every summary figure and filter count, and no other', () => {
  const html = pageHTML();
  const keys = Object.keys(dashboard.summaryView(itemViewModule.summarize({})));
  const sums = [...html.matchAll(/data-sum="([\w.]+)"/g)].map(m => m[1]);
  const counts = [...html.matchAll(/data-count="(\w+)"/g)].map(m => `count.${m[1]}`);
  assert.deepEqual([...sums, ...counts].sort(), keys.sort());
  // What needs attention is the list's first group, not a figure up here.
  assert.equal(/data-sum-tile|degradedTile/.test(html), false);
});

// dialog.js on a page it shares with the other users, with the real overlay.js.
function dialogDom(page = overlayPage()) {
  const els = {};
  const el = id => (els[id] ||= page.overlays[id] || Object.assign(fakeEl(), { dataset: {}, id }));
  const document = Object.assign(Object.create(page.document), { getElementById: el, createElement: fakeEl });
  const ctx = domHarness('dialog.js', { document, imports: { './overlay.js': page.overlayNs } });
  ctx.initDialog();
  return {
    ctx, el, page,
    ask: () => ctx.confirmAction({ title: 'T', body: ['a', 'b'], warning: 'w', confirmLabel: '重啟', destructive: true }),
    click: target => el('confirmOverlay').listeners.click({ target }),
    button: kind => ({ closest: sel => (sel === '[data-confirm]' ? { dataset: { confirm: kind } } : null) }),
  };
}

test('each overlay opens on top with focus in place, and Escape and a click on its backdrop run its own close', async () => {
  const page = overlayPage();
  const forms = formsDom({ page }), exp = exportsDom({ page }), dialog = dialogDom(page);
  let pending;
  const cases = {
    addOverlay: {
      open: () => forms.ctx.openAdd(), focus: () => page.overlays.addOverlay.field,
      after: () => { assert.equal(forms.node('addForm').resets, 0, 'closing the add drawer keeps what was typed'); },
    },
    editOverlay: {
      open: () => forms.ctx.openEdit('a'), focus: () => page.overlays.editOverlay.field,
      after: async () => { await forms.submit('editForm'); assert.equal(forms.calls.length, 0, 'closeEdit ran: nothing is being edited'); },
    },
    deleteOverlay: {
      open: () => forms.ctx.deleteChannel('c'), focus: () => page.overlays.deleteOverlay.safe,
      after: async () => { await forms.submit('deleteForm'); assert.equal(forms.calls.length, 0, 'closeDelete ran: nothing is being deleted'); },
    },
    confirmOverlay: {
      open: () => { pending = dialog.ask(); }, focus: () => page.overlays.confirmOverlay.safe,
      after: async () => { assert.equal(await pending, false, 'the dialog answers no'); },
    },
    exportOverlay: {
      open: () => exp.ctx.openExport('ch'), focus: () => exp.closeButton,
      after: async () => {
        exp.calls[exp.calls.length - 1].resolve(answer());
        await new Promise(r => setImmediate(r));
        assert.equal(page.overlays.exportOverlay.classList.contains('open'), false, 'drawer.close() ran: a late answer does not reopen it');
      },
    },
  };
  for (const [id, c] of Object.entries(cases)) {
    for (const way of ['Escape', 'a click on the backdrop']) {
      const trigger = page.onPage('trigger');
      page.document.activeElement = trigger;
      c.open();
      assert.deepEqual(page.openIds(), [id], `${id} is the top overlay`);
      assert.deepEqual(page.inertIds(), page.inertExcept(id), `${id}: the page behind is inert`);
      assert.equal(page.document.activeElement, c.focus(), `${id} takes focus`);
      if (way === 'Escape') page.press('Escape'); else page.click(page.overlays[id]);
      assert.deepEqual(page.openIds(), [], `${id} closes on ${way}`);
      assert.deepEqual(page.inertIds(), []);
      assert.equal(page.document.activeElement, trigger, `${id} gives focus back`);
      await c.after();
    }
  }
});

test('Escape closes one overlay at a time, the Export drawer under an edit drawer last', () => {
  const page = overlayPage();
  const edit = formsDom({ page }), exp = exportsDom({ page });
  exp.ctx.openExport('ch');
  edit.ctx.openEdit('a');
  assert.deepEqual(page.openIds(), ['editOverlay', 'exportOverlay']);
  page.press('Escape');
  assert.deepEqual(page.openIds(), ['exportOverlay'], 'one Escape closes only the edit drawer');
  assert.equal(page.document.activeElement, exp.closeButton, 'and the Export drawer has focus again');
  page.press('Escape');
  assert.deepEqual(page.openIds(), []);
});

test('the confirm dialog resolves on its buttons, and a second request answers the first with no', async () => {
  const d = dialogDom();
  const { el, ask, click, button, page } = d;
  const trigger = page.onPage('trigger');
  page.document.activeElement = trigger;

  let answer = ask();
  assert.equal(el('confirmOverlay').classList.contains('open'), true);
  assert.equal(el('confirmOk').textContent, '重啟');
  assert.equal(el('confirmOk').classList.contains('btn-destructive'), true);
  assert.deepEqual(el('confirmBody').children.map(p => p.textContent), ['a', 'b', 'w']);
  assert.deepEqual(el('confirmBody').children.map(p => p.className), ['', '', 'note warn'], 'the warning is the boxed one');
  click(button('ok'));
  assert.equal(await answer, true);
  assert.equal(el('confirmOverlay').classList.contains('open'), false);

  answer = ask();
  click(button('cancel'));
  assert.equal(await answer, false);

  // A request while one is unanswered answers it no and reuses the dialog;
  // focus still goes back to what had it before the first.
  page.document.activeElement = trigger;
  const first = ask();
  const second = ask();
  assert.equal(await first, false);
  assert.deepEqual(page.openIds(), ['confirmOverlay']);
  click(button('ok'));
  assert.equal(await second, true);
  assert.equal(page.document.activeElement, trigger);
});

test('a field error on a radio group marks its segmented box and focuses the checked option', () => {
  const h = formsDom();
  const box = { setAttribute() {} };
  const radio = (checked, disabled = false) => ({ checked, disabled, closest: sel => (sel === '.segmented' ? box : null), focus() {} });
  const dash = radio(false), hls = radio(true);
  const t = h.ctx.fieldTarget([dash, hls]);
  assert.equal(t.mark, box, 'the outline goes on the whole group');
  assert.equal(t.focus, hls, 'focus lands on the checked option');
  assert.equal(h.ctx.fieldTarget([radio(true, true), radio(false, true)]), null, 'a disabled group (key mode in edit) is left alone');
  const input = { disabled: false, setAttribute() {}, focus() {} };
  assert.deepEqual(Object.keys(h.ctx.fieldTarget(input)), ['mark', 'focus']);
  assert.equal(h.ctx.fieldTarget(input).mark, input);
  assert.equal(h.ctx.fieldTarget(undefined), null);
});

// toast.js on a fake document, with the timers it sets recorded.
function toastDom() {
  const els = {};
  const el = id => (els[id] ||= Object.assign(fakeEl(), { id, dataset: {} }));
  el('msg').hidden = true;
  // The toast stands 24px above the bottom of an 800px viewport and is `tall`
  // px high; #toastRoom is the element the page keeps clear with.
  const stand = { tall: 60 };
  el('msg').getBoundingClientRect = () => ({ top: 800 - 24 - stand.tall });
  el('toastRoom').style = { height: '' };
  const observed = [];
  const timers = new Map();
  let next = 0;
  const ctx = domHarness('toast.js', {
    document: { getElementById: el },
    innerHeight: 800,
    ResizeObserver: class { constructor(fn) { observed.push(fn); } observe() {} },
    setTimeout(fn, delay) { timers.set(++next, { fn, delay }); return next; },
    clearTimeout(id) { timers.delete(id); },
  });
  return { ctx, el, timers, stand, observed };
}

test('the page keeps room for the toast at its end while the toast shows, as the toast is tall, and gives it back', () => {
  const h = toastDom();
  const room = () => h.el('toastRoom').style.height;
  assert.equal(room(), '', 'no toast, no room');
  h.ctx.showMsg('還原成直播失敗。', 'err', { detail: 'channel is not in VOD mode' });
  assert.equal(room(), `${60 + 24 + 16}px`, 'its height, its distance from the bottom and a gap');
  h.stand.tall = 140; // a longer message, or a narrower window, makes it taller
  h.ctx.showMsg('另一則更長的訊息', 'err');
  assert.equal(room(), `${140 + 24 + 16}px`, 'a replaced message');
  h.stand.tall = 200; // the toast wrapping again on resize, with the message unchanged
  assert.equal(h.observed.length, 1, 'the toast is watched for size changes');
  h.observed[0]();
  assert.equal(room(), `${200 + 24 + 16}px`);
  h.ctx.clearMsg();
  assert.equal(room(), '', 'the extra room goes with the toast');
  h.ctx.showMsg('已重啟', 'ok');
  assert.notEqual(room(), '');
  h.timers.forEach(t => t.fn());
  assert.equal(room(), '', 'a message that clears itself gives it back too');
  assert.match(pageHTML(), /<div class="toast-room" id="toastRoom" aria-hidden="true"><\/div>\n<\/div>/, 'the last thing in the shell');
});

test('announce writes the status region and nothing else, and says the same words again after a reset', () => {
  const h = toastDom();
  h.ctx.announce('gateway 已連線');
  assert.equal(h.el('announce').textContent, 'gateway 已連線');
  h.ctx.announce('');
  assert.equal(h.el('announce').textContent, '');
  assert.equal(h.el('msg').hidden, true, 'the toast is not touched');
  assert.equal(h.el('msgText').textContent, '');
});

test('the toast shows untranslated server words on their own line, and errors stay until closed', () => {
  const h = toastDom();
  h.ctx.showMsg('還原成直播失敗。', 'err', { detail: 'channel is not in VOD mode' });
  assert.equal(h.el('msg').hidden, false);
  assert.equal(h.el('msgText').textContent, '還原成直播失敗。');
  assert.equal(h.el('msgDetail').textContent, '技術細節：channel is not in VOD mode');
  assert.equal(h.el('msgDetail').hidden, false);
  assert.equal(h.timers.size, 0, 'an error has no timer: it stays until closed');

  h.ctx.showMsg('已重啟', 'ok');
  assert.equal(h.el('msgDetail').hidden, true, 'a message without detail hides the old detail line');
  assert.deepEqual([...h.timers.values()].map(t => t.delay), [4000], 'success clears itself');
});

test('poll failures read as causes, and recovery clears only the outage notice', () => {
  const reason = (err, timedOut = false) => plain(dashboard.pollErrorText(err, timedOut));
  assert.deepEqual(reason(new Error('x'), true), { text: '取得頻道狀態逾時，將持續重試…', detail: '' });
  assert.deepEqual(reason(new TypeError('Failed to fetch')), { text: '無法連線到 gateway（可能正在重啟或已停止），將持續重試…', detail: '' });
  assert.deepEqual(reason(Object.assign(new Error('unauthorized'), { status: 401 })), { text: '登入已失效，正在前往登入頁…', detail: '' },
    'no "retrying" when the page is leaving for the login page');
  assert.deepEqual(reason(new Error('HTTP 502')), { text: 'gateway 回應異常（HTTP 502），將持續重試…', detail: '' });
  assert.deepEqual(reason(new Error('disk on fire')), { text: '無法取得頻道狀態，將持續重試…', detail: 'disk on fire' },
    'the server words go on the second line, not into the sentence');

  const h = toastDom();
  const outage = reason(new Error('HTTP 502')).text;
  h.ctx.showMsg(outage, 'err', { sticky: true });
  h.ctx.clearMsgIf(outage);
  assert.equal(h.el('msg').hidden, true, 'recovery clears the outage notice');

  h.ctx.showMsg(outage, 'err', { sticky: true });
  h.ctx.showMsg('重啟失敗。', 'err', { detail: 'boom' }); // the operator acts meanwhile
  h.ctx.clearMsgIf(outage);
  assert.equal(h.el('msg').hidden, false, 'an unrelated error the operator has not read stays');
  assert.equal(h.el('msgText').textContent, '重啟失敗。');
});

test('a field error on a radio group goes after its segmented box', async () => {
  const h = formsDom();
  const form = h.node('editForm');
  form.id = 'editForm';
  const band = Object.assign(fakeEl('p'), { hidden: true });
  form.querySelector = sel => (sel === '[data-form-error]' ? band : sel.includes('submit') ? form.button : null);
  form.querySelectorAll = () => [];
  const placed = [];
  const box = { setAttribute() {}, insertAdjacentElement: (where, el) => placed.push([where, el]) };
  const described = [];
  const radio = checked => ({ checked, disabled: false, closest: () => box, focus() {}, setAttribute: (k, v) => k === 'aria-describedby' && described.push(v) });
  form.elements.source_type = [radio(true), radio(false)];
  h.ctx.showFormError(form, Object.assign(new Error('invalid channel configuration: key_mode and content_keys are fixed when'), { code: 'strands_keys', field: 'source_type' }), '無法儲存');
  assert.equal(placed.length, 1);
  assert.equal(placed[0][0], 'afterend', 'under the whole group, not inside it');
  assert.match(placed[0][1].textContent, /^入庫時解密的頻道不能改來源類型/);
  assert.deepEqual(described, ['editForm-source_type-error'], 'the checked option is described by it');
  assert.equal(band.textContent, '無法儲存：請修正「來源類型」。');
});

// ── The check on field names ────────────────────────────────────────────────

// An error named() raised on purpose is not a finding of the test around it:
// the message is taken out of violations.
const refused = fn => {
  assert.throws(fn, /has no field/);
  return violations.splice(0)[0];
};

test('named refuses a field Go does not have, in a fixture and in a read, at any depth', () => {
  assert.equal(refused(() => named('Job', { id: 'e', bogus_field: 1 })), 'Job has no field bogus_field');
  assert.equal(refused(() => named('Job', { error: { code: 'x', nope: 1 } })), 'Failure has no field nope', 'a nested struct');
  assert.equal(refused(() => named('[]Job', [{ id: 'e' }, { sized: 1 }])), 'Job has no field sized', 'a list');
  assert.equal(refused(() => named('map[string]ChannelInfo', { c: { status: { runing: true } } })), 'ChannelStatus has no field runing', 'a map, then two levels');
  const job = named('Job', { id: 'e', error: { code: 'x' }, state: 'queued' });
  assert.equal(job.id, 'e');
  assert.equal(job.error.code, 'x');
  assert.equal(refused(() => job.error.codee), 'Failure has no field codee', 'a read');
  assert.equal(refused(() => job.size), 'Job has no field size');
  const channels = named('map[string]ChannelInfo', { c: { status: { running: true, actions: ['restart'], progress: {} } } });
  assert.equal(channels.c.status.actions.includes('restart'), true, 'a list answers its own methods');
  assert.equal(refused(() => channels.c.status.progress.segments_stored_), 'ProgressStats has no field segments_stored_');
});

test('named passes null, scalars, symbols and what every object answers', () => {
  assert.equal(named('Job', null), null);
  assert.equal(named('Job', undefined), undefined);
  assert.equal(named('string', 'x'), 'x');
  const job = named('Job', { id: 'e' });
  assert.equal(job.state, undefined, 'a field Go has, absent from this value');
  assert.equal(typeof job.toString, 'function');
  assert.equal(job.constructor, Object);
  assert.equal(job.then, undefined, 'awaiting a value does not trip it');
  assert.equal(JSON.stringify(job), '{"id":"e"}');
  assert.equal(job[Symbol.toStringTag], undefined);
  assert.deepEqual([...named('[]Job', [{ id: 'a' }, { id: 'b' }])].map(j => j.id), ['a', 'b']);
});

test('the entry points the tests use hold what they are given to the names file', () => {
  const bogus = { running: true, mode: 'live', segments_stored_total: 1 };
  assert.equal(refused(() => itemView('c', {}, bogus)), 'ChannelStatus has no field segments_stored_total');
  assert.equal(refused(() => itemView('c', { sourceUrl: 'x' }, { running: true })), 'PublicConfig has no field sourceUrl');
  assert.equal(refused(() => exportDrawer.exportRowView({ id: 'e', bogus_field: 1 }, false)), 'Job has no field bogus_field');
  assert.equal(refused(() => itemViewModule.trackRowView({ rep_id: 'v', repId: 'v' })), 'TrackStats has no field repId');
  assert.equal(refused(() => itemViewModule.summarize({ c: { config: {}, status: bogus } })), 'ChannelStatus has no field segments_stored_total');
  assert.equal(refused(() => fmt.reasonText({ code: 'holes', rep: 'v' })), 'Reason has no field rep');
  assert.equal(refused(() => channelForm.loadedValues({ sourceUrl: 'x' }, null)), 'PublicConfig has no field sourceUrl');
  const items = domHarness('items.js', { document: {}, imports: itemsImports, ...syncTimers });
  assert.equal(refused(() => items.renderItems(fakeEl(), { c: { config: { title: 'T' }, status: { running: true, bogus_field: 1 } } }, null)), 'ChannelStatus has no field bogus_field');
  assert.equal(refused(() => items.renderExportRows(fakeEl(), [{ id: 'e', bogus_field: 1 }], false)), 'Job has no field bogus_field');
});

test('an answer the fake api gives is held to the call\'s answer type, even where the UI would swallow the failure', async () => {
  const calls = [];
  const request = () => { const d = deferred(); calls.push(d); return d.promise; };
  const drawer = exportDrawer.createExportDrawer({
    api: { preflight: request, start: request },
    readSelection: () => ({ video_rep: 'v' }), render() {}, notify() {}, changed() {},
  });
  drawer.open('ch');
  calls[0].resolve({ eligible: true, bogus_field: 1 });
  await tick();
  assert.deepEqual(violations.splice(0), ['Preflight has no field bogus_field']);
});

test('the add form sends only what its field table names', async () => {
  const h = formsDom({ FormData: class { entries() { return [['title', 'x'], ['sourceUrl', 'y']]; } } });
  h.ctx.openAdd();
  const saved = h.submit('addForm');
  const body = h.calls[0].args[0];
  assert.equal(body.title, 'x');
  assert.equal('sourceUrl' in body, false);
  h.calls[0].resolve({}); await saved;
});

// api.js is where the page's requests are spelled and where an error body
// becomes the Error the rest of the page reads.
test('api.js calls only endpoints the Go side serves, sends each its names, and reads an error body by its names', async () => {
  const sent = [], went = [];
  let reply = { status: 200, text: '' }, parseAs = null;
  const api = domHarness('api.js', {
    window: { location: { assign: url => went.push(url) } },
    fetch: async (url, init) => {
      sent.push({ method: init.method, url, body: init.body });
      return { status: reply.status, ok: reply.status >= 200 && reply.status < 300, text: async () => reply.text };
    },
    // What api.js parses out of an answer is Go data.
    JSON: { stringify: JSON.stringify, parse: text => (parseAs ? named(parseAs, JSON.parse(text)) : JSON.parse(text)) },
  });
  const selection = { video_rep: 'v', audio_reps: ['a'], allow_holes: false };
  await api.listChannels();
  await api.createChannel({ source_url: 'u', title: 't' });
  await api.updateChannel('ch id', { source_url: 'u' });
  await api.deleteChannel('ch id');
  await api.deleteChannel('ch id', { purge: true });
  await api.restartChannel('ch id');
  await api.stopChannel('ch id');
  await api.transitionToVOD('ch id');
  await api.restoreToLive('ch id');
  await api.addKeys('ch id', ['kid:key']);
  await api.preflightExport('ch id');
  await api.startExport('ch id', selection);
  await api.listExports();
  await api.getDisk();
  await api.cancelExport('ex id');
  await api.deleteExport('ex id');
  sent.push({ method: 'GET', url: api.exportFileURL('ex id') });

  const rowOf = ({ method, url }) => names.endpoints.find(e => e.method === method
    && e.path.replace('{channelID}', 'ch%20id').replace('{exportID}', 'ex%20id') === url.split('?')[0]);
  const called = new Set();
  for (const call of sent) {
    const row = rowOf(call);
    assert.ok(row, `${call.method} ${call.url} is not an endpoint in the names file`);
    called.add(row);
    if (call.body === undefined) continue;
    assert.ok(row.request, `${call.method} ${row.path} takes no body, and api.js sends one`);
    named(row.request, JSON.parse(call.body));
  }
  assert.deepEqual(names.endpoints.filter(e => !called.has(e)).map(e => `${e.method} ${e.path}`), [],
    'endpoints the names file lists that api.js never calls');
  assert.deepEqual(JSON.parse(sent.find(c => c.url.endsWith('/keys')).body), { content_keys: ['kid:key'] });

  // An error body becomes an Error with the body's code, field and item, and
  // the HTTP status.
  parseAs = 'errorBody';
  reply = { status: 409, text: JSON.stringify({ error: 'server words', code: 'wrong_mode', field: 'source_url', item: 2 }) };
  const err = await api.restartChannel('ch id').then(() => null, e => e);
  assert.deepEqual({ message: err.message, status: err.status, code: err.code, field: err.field, item: err.item },
    { message: 'server words', status: 409, code: 'wrong_mode', field: 'source_url', item: 2 });
  // An answer that is not JSON still fails, by its status.
  parseAs = null;
  reply = { status: 502, text: '<html>' };
  assert.equal((await api.listChannels().then(() => null, e => e)).message, 'HTTP 502');
  assert.deepEqual(went, []);
  // An ended session sends the page to log in.
  reply = { status: 401, text: '' };
  await api.listChannels().then(() => null, () => null);
  assert.deepEqual(went, ['/admin/login']);
});

// The disk: what a detail says its directory holds, what the page head and the
// list of leftover directories say, and how a failed call reads.
const diskStatus = (extra = {}) => ({ running: true, mode: 'live', actions: [], ...extra });

test('a detail shows what its directory holds, 計算中 until it is measured, and 0 B for no Exports', () => {
  const html = pageHTML();
  const item = templateHTML(html, 'channelItemTpl');
  assert.match(item, /磁碟用量/);
  assert.match(item, /<span data-f="diskMeasuring">計算中<\/span>/);
  assert.match(item, /<span>頻道資料<\/span> <span class="mono" data-f="diskData">/);
  assert.match(item, /Export <span class="mono" data-f="diskExport">/);

  const measured = view(diskStatus({ disk: { data_bytes: 1572864, export_bytes: 2048 } }));
  assert.deepEqual([measured.diskMeasuring, measured.diskFigures], [{ hidden: true }, { hidden: false }]);
  assert.deepEqual([measured.diskData, measured.diskExport], [{ text: '1.5 MiB' }, { text: '2.0 KiB' }]);

  const unmeasured = view(diskStatus());
  assert.deepEqual([unmeasured.diskMeasuring, unmeasured.diskFigures], [{ hidden: false }, { hidden: true }]);
  assert.deepEqual([unmeasured.diskData, unmeasured.diskExport], [{ text: '' }, { text: '' }], 'the figures are written empty before there is a measurement');

  const noExports = view(diskStatus({ disk: { data_bytes: 0, export_bytes: 0 } }));
  assert.deepEqual([noExports.diskMeasuring, noExports.diskData, noExports.diskExport], [{ hidden: true }, { text: '0 B' }, { text: '0 B' }]);

  // 已存 is what the channel wrote since it started, and keeps its own place.
  const both = view(diskStatus({ progress: { segments_stored: 1, bytes_stored: 5000 }, disk: { data_bytes: 900000, export_bytes: 0 } }));
  assert.deepEqual([both.statBytes, both.diskData], [{ text: '4.9' }, { text: '879 KiB' }]);

  // On the page's own templates: measuring becomes the figures, and back.
  const nodes = itemTemplates(html);
  const items = domHarness('items.js', { document: { getElementById: id => nodes[id], createElement: fakeEl }, imports: itemsImports, ...syncTimers });
  const list = fakeEl();
  const draw = status => items.renderItems(list, plain({ c: { config: { title: 'T' }, status } }), null);
  const ref = name => list.children.find(c => c.dataset && c.dataset.channelId === 'c').querySelectorAll().find(r => r.dataset.f === name);
  draw(diskStatus());
  assert.deepEqual([ref('diskMeasuring').hidden, ref('diskFigures').hidden], [false, true]);
  draw(diskStatus({ disk: { data_bytes: 2048, export_bytes: 0 } }));
  assert.deepEqual([ref('diskMeasuring').hidden, ref('diskFigures').hidden, ref('diskData').textContent, ref('diskExport').textContent],
    [true, false, '2.0 KiB', '0 B']);
});

test('the page head says what the disk holds and has free, and 未知 where it cannot say', () => {
  const { diskView } = dashboard;
  const known = diskView({ free_bytes: 120 * 2 ** 30, total_bytes: 500 * 2 ** 30, used_bytes: 3 * 2 ** 30, leftovers: [] });
  assert.deepEqual([known.used.text, known.free.text, known.free.label, known.leftovers], ['3.0 GiB', '120 GiB', '磁碟剩餘（共 500 GiB）', []]);
  // A host that cannot report its filesystem still has the gateway's own figure.
  const noFree = diskView({ used_bytes: 1024, leftovers: [] });
  assert.deepEqual([noFree.used.text, noFree.free.text, noFree.free.label], ['1.0 KiB', '—', '磁碟剩餘']);
  // A full disk is a figure, not an unknown one.
  const full = diskView({ free_bytes: 0, total_bytes: 1024, used_bytes: 0, leftovers: [] }).free;
  assert.deepEqual([full.text, full.label], ['0 B', '磁碟剩餘（共 1.0 KiB）']);
  // A failed call knows neither.
  const failed = diskView(null);
  assert.deepEqual([failed.used.text, failed.free.text, failed.free.label, failed.leftovers], ['未知', '—', '磁碟剩餘', []]);

  const html = pageHTML();
  assert.match(html, /id="diskUsed">—<\/span><span>磁碟已用<\/span>/);
  assert.match(html, /id="diskFree">—<\/span><span id="diskFreeLabel">磁碟剩餘<\/span>/);
  assert.doesNotMatch(html, /已存<\/li>|data-sum="stored"/, 'the summary no longer says 已存');
});

function diskDom() {
  const html = pageHTML();
  const declared = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const nodes = new Map(Object.entries(itemTemplates(html)));
  const node = id => {
    if (!declared.has(id)) throw new Error(`index.html declares no element with id ${id}`);
    if (!nodes.has(id)) nodes.set(id, fakeEl());
    return nodes.get(id);
  };
  const document = { getElementById: node, createElement: fakeEl };
  const items = domHarness('items.js', { document, imports: itemsImports, ...syncTimers });
  const disk = domHarness('disk.js', { document, imports: { './items.js': items, './dashboard.mjs': dashboard } });
  const rowsOf = () => node('leftoverList').children.map(li => Object.fromEntries(li.querySelectorAll().map(r => [r.dataset.f, r.textContent])));
  return { disk, node, rowsOf, rowEls: () => node('leftoverList').children };
}
const diskAnswer = (leftovers, extra = {}) => ({ free_bytes: 2048, total_bytes: 4096, used_bytes: 1024, leftovers, ...extra });

test('the leftover list is hidden when empty, and shows each directory with its data and Export apart only when both exist', () => {
  const h = diskDom();
  h.disk.renderDisk(diskAnswer([]));
  assert.equal(h.node('leftovers').hidden, true);
  assert.deepEqual([h.node('diskUsed').textContent, h.node('diskFree').textContent, h.node('diskFreeLabel').textContent], ['1.0 KiB', '2.0 KiB', '磁碟剩餘（共 4.0 KiB）']);

  h.disk.renderDisk(diskAnswer([
    { name: 'old-a', data_bytes: 1048576, export_bytes: 0 },
    { name: 'old-b', data_bytes: 0, export_bytes: 2048 },
    { name: 'old-c', data_bytes: 1536, export_bytes: 1048576 },
    { name: 'old-d', data_bytes: 0, export_bytes: 0 },
  ]));
  assert.equal(h.node('leftovers').hidden, false);
  assert.deepEqual(h.rowsOf(), [
    { name: 'old-a', size: '1.0 MiB' },
    { name: 'old-b', size: 'Export 2.0 KiB' },
    { name: 'old-c', size: '資料 1.5 KiB · Export 1.0 MiB' },
    { name: 'old-d', size: '0 B' },
  ]);
  assert.match(pageHTML(), /<h2>已刪除頻道留下的資料<\/h2>/);
});

test('a leftover directory name is shown as text, and a row is reused while its directory stays', () => {
  const h = diskDom();
  const hostile = '<b>&"';
  h.disk.renderDisk(diskAnswer([{ name: hostile, data_bytes: 10, export_bytes: 0 }, { name: 'z', data_bytes: 1, export_bytes: 0 }]));
  const [first] = h.rowEls();
  const name = first.querySelectorAll().find(r => r.dataset.f === 'name');
  assert.equal(name.textContent, hostile);
  assert.equal(name.children.length, 0, 'no markup was made from the name');

  h.disk.renderDisk(diskAnswer([{ name: hostile, data_bytes: 2048, export_bytes: 0 }]));
  assert.equal(h.rowEls().length, 1, 'a directory that is gone loses its row');
  assert.equal(h.rowEls()[0], first);
  assert.deepEqual(h.rowsOf(), [{ name: hostile, size: '2.0 KiB' }]);
});

test('a failed disk call reads 未知 and hides the leftovers, and does not touch the channel items', () => {
  const h = diskDom();
  h.disk.renderDisk(diskAnswer([{ name: 'old', data_bytes: 1, export_bytes: 0 }]));
  h.disk.renderDisk(null);
  assert.deepEqual([h.node('diskUsed').textContent, h.node('diskFree').textContent, h.node('diskFreeLabel').textContent, h.node('leftovers').hidden], ['未知', '—', '磁碟剩餘', true]);
  assert.equal(h.rowEls().length, 0);
  // The next good answer brings it all back.
  h.disk.renderDisk(diskAnswer([{ name: 'old', data_bytes: 1, export_bytes: 0 }]));
  assert.deepEqual([h.node('diskUsed').textContent, h.node('leftovers').hidden, h.rowEls().length], ['1.0 KiB', false, 1]);
});

// Low free space: the notice under the page head, and the item of a channel
// whose ingest is held.
const lowSpace = (state, extra = {}) => ({ state, warn_bytes: 10 * 2 ** 30, stop_bytes: 2 * 2 ** 30, resume_at_bytes: 4 * 2 ** 30,
  ...(state === 'ok' ? {} : { since: '2026-12-08T10:15:00Z' }), ...extra });
const lowNote = (disk) => {
  const h = diskDom();
  h.disk.renderDisk(disk);
  return { shown: !h.node('lowSpaceNote').hidden, text: h.node('lowSpaceNote').textContent, cls: h.node('lowSpaceNote').className };
};

test('the low-space notice is hidden while the space is fine, absent, or the disk call failed', () => {
  const { diskView } = dashboard;
  assert.deepEqual(diskView(diskAnswer([], { low_space: lowSpace('ok') })).lowSpace, { hidden: true });
  assert.deepEqual(diskView(diskAnswer([])).lowSpace, { hidden: true }, 'an answer without low_space');
  assert.deepEqual(diskView(null).lowSpace, { hidden: true });
  assert.match(pageHTML(), /<p class="note warn" id="lowSpaceNote" role="status" hidden><\/p>/);
  assert.equal(lowNote(diskAnswer([], { low_space: lowSpace('ok') })).shown, false);
  assert.equal(lowNote(diskAnswer([])).shown, false);
  assert.equal(lowNote(null).shown, false);
});

test('below the warn level the notice warns with the free space and the level, in the warning tone', () => {
  const GiB = 2 ** 30;
  const warn = lowNote(diskAnswer([], { free_bytes: 6 * GiB, total_bytes: 100 * GiB, low_space: lowSpace('warn') }));
  assert.deepEqual(warn, { shown: true, text: '磁碟空間偏低：剩餘 6.0 GiB，低於警告門檻 10 GiB', cls: 'note warn' });
  // The stop level being off does not change it.
  assert.equal(lowNote(diskAnswer([], { free_bytes: 6 * GiB, low_space: lowSpace('warn', { stop_bytes: 0, resume_at_bytes: 0 }) })).text,
    '磁碟空間偏低：剩餘 6.0 GiB，低於警告門檻 10 GiB');
  // A host that cannot say what is free leaves that part out.
  assert.equal(lowNote({ used_bytes: 1, leftovers: [], low_space: lowSpace('warn') }).text, '磁碟空間偏低：低於警告門檻 10 GiB');
});

test('with ingest held the notice says so, that content stays and nothing is deleted, and when it resumes, in the error tone', () => {
  const GiB = 2 ** 30;
  const held = lowNote(diskAnswer([], { free_bytes: 1.5 * GiB, total_bytes: 100 * GiB, low_space: lowSpace('held') }));
  assert.deepEqual(held, {
    shown: true, cls: 'note err',
    text: '磁碟空間不足（剩餘 1.5 GiB），所有頻道已暫停擷取。已存內容仍可播放，不會刪除任何資料。剩餘空間回到 4.0 GiB 後自動恢復。',
  });
  // The warn level being off does not change it.
  assert.equal(lowNote(diskAnswer([], { free_bytes: 1.5 * GiB, low_space: lowSpace('held', { warn_bytes: 0 }) })).text, held.text);

  // The notice follows the state: held, back to warn, then gone, and a failed call hides it.
  const h = diskDom();
  const note = h.node('lowSpaceNote');
  const draw = (state, free) => h.disk.renderDisk(diskAnswer([], { free_bytes: free * GiB, low_space: lowSpace(state) }));
  draw('held', 1);
  assert.deepEqual([note.hidden, note.className], [false, 'note err']);
  draw('warn', 6);
  assert.deepEqual([note.hidden, note.className, /^磁碟空間偏低/.test(note.textContent)], [false, 'note warn', true]);
  draw('ok', 50);
  assert.equal(note.hidden, true);
  draw('held', 1);
  h.disk.renderDisk(null);
  assert.equal(note.hidden, true);
});

// The zone a test clock is in, for the duration of fn. Node follows TZ at run time.
function inZone(zone, fn) {
  const was = process.env.TZ;
  process.env.TZ = zone;
  try { fn(); } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
}

test('a time is MM-DD HH:MM within the current year and carries its year otherwise, and its title says it in full with the zone', () => {
  inZone('Asia/Taipei', () => {
    const now = Date.parse('2026-12-14T09:00:00+08:00');
    const cases = [
      // [iso, short, full]
      ['2026-12-13T19:43:05+08:00', '12-13 19:43', '2026-12-13 19:43:05 UTC+8'],
      ['2026-01-01T00:00:00+08:00', '01-01 00:00', '2026-01-01 00:00:00 UTC+8'],
      ['2025-12-31T23:59:59+08:00', '2025-12-31 23:59', '2025-12-31 23:59:59 UTC+8'],
      ['2027-01-01T00:00:00+08:00', '2027-01-01 00:00', '2027-01-01 00:00:00 UTC+8'],
      ['2026-12-31T16:30:00Z', '2027-01-01 00:30', '2027-01-01 00:30:00 UTC+8'], // the local year decides, not UTC's
    ];
    for (const [iso, short, full] of cases) {
      assert.equal(fmt.shortTime(iso, now), short, iso);
      assert.equal(fmt.fullTime(iso), full, iso);
    }
    // The same instant is this year's or last year's by the clock it is asked at.
    assert.equal(fmt.shortTime('2026-12-13T19:43:05+08:00', Date.parse('2027-01-02T00:00:00+08:00')), '2026-12-13 19:43');
    for (const bad of ['', undefined, 'not a time']) assert.deepEqual([fmt.shortTime(bad, now), fmt.fullTime(bad)], ['', ''], String(bad));
  });
  inZone('UTC', () => assert.equal(fmt.fullTime('2026-12-13T19:43:05Z'), '2026-12-13 19:43:05 UTC+0'));
  inZone('America/St_Johns', () => assert.equal(fmt.fullTime('2026-12-13T19:43:05Z'), '2026-12-13 16:13:05 UTC-3:30'));
  inZone('Asia/Kolkata', () => assert.equal(fmt.fullTime('2026-12-13T19:43:05Z'), '2026-12-14 01:13:05 UTC+5:30'));
});

test('an Export row shows its time with a title that says it in full', () => {
  inZone('Asia/Taipei', () => {
    const row = exportDrawer.exportRowView(named('Job', { id: 'e1', channel_id: 'c', state: 'completed', filename: 'a.mp4', size_bytes: 1, created_at: '2025-12-13T19:43:05+08:00' }), false);
    assert.deepEqual(plain(row.refs.time), { text: '2025-12-13 19:43', attrs: { title: '2025-12-13 19:43:05 UTC+8' } });
    const none = exportDrawer.exportRowView(named('Job', { id: 'e1', channel_id: 'c', state: 'queued', filename: 'a.mp4' }), false);
    assert.deepEqual(plain(none.refs.time), { text: '', attrs: { title: null } });
  });
});

test('an item says its ingest is held for low disk space and since when, and keeps its mode badge and group', () => {
  // Local June 8th of this year, so the short time carries no year whatever the clock.
  const since = new Date(new Date().getFullYear(), 5, 8, 10, 15).toISOString();
  const hold = (extra = {}) => ({ reason: 'low_disk_space', since, free_bytes: 1, resume_at_bytes: 2, ...extra });
  const html = pageHTML();
  assert.match(templateHTML(html, 'channelItemTpl'), /<p class="note warn" data-f="ingestHold" hidden><\/p>/);

  const plainItem = view(diskStatus());
  assert.deepEqual(plainItem.ingestHold, { hidden: true }, 'no hold, nothing shown');

  const when = fmt.shortTime(since);
  assert.match(when, /^\d\d-\d\d \d\d:\d\d$/);
  const held = view(diskStatus({ ingest_hold: hold() }));
  assert.deepEqual(plain(held.ingestHold), { hidden: false, text: `擷取暫停：磁碟空間不足（自 ${when} 起）`, attrs: { title: fmt.fullTime(since) } });
  assert.match(held.ingestHold.attrs.title, /^\d{4}-06-08 10:15:00 UTC[+-]\d/, 'the title has the year, the seconds and the zone');
  assert.equal(held.modeBadge.text, '直播', 'the mode is still shown');
  const ingesting = view(diskStatus({ mode: 'static_ingesting', ingest_hold: hold() }));
  assert.deepEqual([ingesting.modeBadge.text, ingesting.ingestHold.hidden], ['下載中', false]);

  // A reason the page has no words for still reads as held; a missing since is left out.
  assert.equal(view(diskStatus({ ingest_hold: hold({ reason: 'something_new' }) })).ingestHold.text, `擷取暫停（自 ${when} 起）`);
  const noSince = view(diskStatus({ ingest_hold: hold({ since: undefined }) })).ingestHold;
  assert.equal(noSince.text, '擷取暫停：磁碟空間不足');
  assert.equal(noSince.attrs.title, null, 'no time, no title');

  // It is not a fault of the channel: not degraded, not in 需要處理, not counted as 異常.
  const status = diskStatus({ ingest_hold: hold() });
  assert.equal(itemViewModule.isDegraded(status), false);
  assert.equal(itemView('c', {}, status).root.degraded, '');
  assert.deepEqual(plain(itemViewModule.groupChannels({ c: { config: {}, status } })).map(g => g.key), ['healthy']);
  assert.equal(itemViewModule.summarize({ c: { config: {}, status } }).degraded, 0);

  // On the page's own templates: the box shows while the hold lasts and goes after.
  const nodes = itemTemplates(html);
  const items = domHarness('items.js', { document: { getElementById: id => nodes[id], createElement: fakeEl }, imports: itemsImports, ...syncTimers });
  const list = fakeEl();
  const draw = s => items.renderItems(list, plain({ c: { config: { title: 'T' }, status: s } }), null);
  const ref = name => list.children.find(c => c.dataset && c.dataset.channelId === 'c').querySelectorAll().find(r => r.dataset.f === name);
  draw(status);
  assert.deepEqual([ref('ingestHold').hidden, ref('ingestHold').textContent], [false, `擷取暫停：磁碟空間不足（自 ${when} 起）`]);
  draw(diskStatus());
  assert.equal(ref('ingestHold').hidden, true);
});

test('a channel that failed to start says so in its detail, with the server words, and stays a 未執行 row with its 啟動 button', () => {
  // Local June 8th of this year, and one of last year, so the short time reads as the page's other times do.
  const at = new Date(new Date().getFullYear(), 5, 8, 10, 15).toISOString();
  const lastYear = new Date(new Date().getFullYear() - 1, 11, 3, 9, 5).toISOString();
  const message = 'recover interrupted decryption: /data/c/periods/p0/audio_1 and the copy moved aside both exist';
  const html = pageHTML();
  assert.match(templateHTML(html, 'channelItemTpl'), /<p class="note warn" data-f="startFailure" hidden><\/p>/);
  const stopped = (extra = {}) => ({ running: false, stopped: false, actions: ['restart', 'delete'], ...extra });

  assert.deepEqual(view(stopped()).startFailure, { hidden: true }, 'no failure, nothing shown');

  const refs = view(stopped({ start_failure: { message, at } }));
  assert.equal(refs.startFailure.hidden, false);
  assert.deepEqual(entriesOf(refs.startFailure), [[`上次啟動失敗（${fmt.shortTime(at)}）`, message]], 'the sentence, then the server words unchanged');
  assert.match(fmt.shortTime(at), /^06-08 10:15$/);
  assert.deepEqual(plain(refs.startFailure.attrs), { title: fmt.fullTime(at) });
  assert.match(refs.startFailure.attrs.title, /^\d{4}-06-08 10:15:00 UTC[+-]\d/);
  assert.match(entriesOf(view(stopped({ start_failure: { message, at: lastYear } })).startFailure)[0][0], /^上次啟動失敗（\d{4}-12-03 09:05）$/, 'another year says its year');
  // A time the page cannot read leaves the time out, and the title with it.
  const noTime = view(stopped({ start_failure: { message } })).startFailure;
  assert.deepEqual([entriesOf(noTime)[0][0], noTime.attrs.title], ['上次啟動失敗', null]);

  // The row: one warning, the same tag and button as without it, the same group.
  for (const base of [stopped(), stopped({ stopped: true })]) {
    const without = view(base);
    const withFailure = view({ ...base, start_failure: { message, at } });
    assert.deepEqual([withFailure.warnCount.hidden, withFailure.warnCount.text], [false, '1 則警告']);
    assert.deepEqual(plain(withFailure.modeBadge), plain(without.modeBadge), 'the tag is as it was');
    assert.deepEqual(plain(withFailure.primaryBtn), plain(without.primaryBtn), 'so is 啟動');
    assert.deepEqual([withFailure.primaryBtn.text, withFailure.primaryBtn.attrs['data-action']], ['啟動', 'restart']);
    assert.deepEqual(plain(withFailure.rowNote), plain(without.rowNote), 'no sentence under the row');
    assert.equal(itemViewModule.isDegraded({ ...base, start_failure: { message, at } }), false);
    const item = itemView('c', {}, { ...base, start_failure: { message, at } });
    assert.deepEqual([item.root.group, item.root.degraded, item.root.mode], ['stopped', '', 'stopped']);
    assert.deepEqual(plain(itemViewModule.groupChannels({ c: { config: {}, status: { ...base, start_failure: { message, at } } } })).map(g => [g.key, g.label]), [['stopped', '未執行']]);
    assert.equal(itemViewModule.summarize({ c: { config: {}, status: { ...base, start_failure: { message, at } } } }).degraded, 0);
  }
  // The detail's other blanks stay: facts empty, VOD and decrypt warnings hidden.
  const blank = view(stopped({ start_failure: { message, at }, vod_warnings: ['a'], decrypt_warnings: [{ kind: 'malformed', message: 'm' }] }));
  assert.deepEqual([blank.vodWarning.hidden, blank.decryptWarning.hidden, blank.factSegs.text], [true, true, '']);

  // A running channel never shows one, whatever its status carries.
  const running = view(diskStatus({ start_failure: { message, at } }));
  assert.equal(running.startFailure.hidden, true);
  assert.equal(running.warnCount.hidden, true);
  assert.equal(itemView('c', {}, diskStatus({ start_failure: { message, at } })).root.group, 'healthy');

  // On the page's own templates: the note draws, is left alone while nothing changes,
  // and the note and the count go with the failure, in the same node.
  const nodes = itemTemplates(html);
  const items = domHarness('items.js', { document: { getElementById: id => nodes[id], createElement: fakeEl }, imports: itemsImports, ...syncTimers });
  const list = fakeEl();
  const draw = s => items.renderItems(list, plain({ c: { config: { title: 'T' }, status: s } }), null);
  const item = () => list.children.find(c => c.dataset && c.dataset.channelId === 'c');
  const ref = name => item().querySelectorAll().find(r => r.dataset.f === name);
  draw(stopped({ start_failure: { message, at } }));
  const node = item();
  const entry = ref('startFailure').children[0];
  assert.deepEqual([ref('startFailure').hidden, ref('warnCount').textContent, ref('warnCount').hidden], [false, '1 則警告', false]);
  assert.deepEqual(noteLines(ref('startFailure')), [[`上次啟動失敗（${fmt.shortTime(at)}）`, `技術細節：${message}`]]);
  assert.equal(ref('startFailure').getAttribute('title'), fmt.fullTime(at));
  draw(stopped({ start_failure: { message, at } }));
  assert.equal(ref('startFailure').children[0], entry, 'the same poll again: the same nodes');
  draw(stopped());
  assert.equal(item(), node, 'the item is not rebuilt');
  assert.deepEqual([ref('startFailure').hidden, ref('warnCount').hidden], [true, true]);
});

test('the poll fetches the disk beside the channels, and a disk call that fails still lets the channels draw', async () => {
  const drawn = [], disks = [], shown = [], cleared = [], said = [], seen = {};
  let opts = null, diskCall = async () => diskAnswer([]);
  const node = () => Object.assign(fakeEl(), { querySelector: () => null });
  // main.js writes the page's words in at start-up: the document has a root element and nothing with a key to fill.
  const document = { getElementById: node, querySelector: node, querySelectorAll: () => [], documentElement: {}, createElement: fakeEl, hidden: false, addEventListener() {} };
  const noop = () => {};
  loadMain(document, pageGlobals(), {
    './api.js': {
      listChannels: async signal => { seen.channels = signal; return { c: { config: {}, status: { running: false } } }; },
      listExports: async () => [],
      getDisk: signal => { seen.disk = signal; return diskCall(); },
    },
    './items.js': { renderItems: (...a) => drawn.push(a) },
    './dashboard.mjs': { createPoller: o => { opts = o; return { start: noop, now: noop }; } },
    './disk.js': { renderDisk: d => disks.push(d) },
    './toast.js': { announce: text => said.push(text), clearMsgIf: text => cleared.push(text), showMsg: (...a) => shown.push(a) },
  });
  const signal = {};
  const good = await opts.fetch(signal);
  assert.deepEqual([seen.channels, seen.disk], [signal, signal]);
  opts.render(good);
  assert.deepEqual(plain(disks), [diskAnswer([])]);

  diskCall = async () => { throw new Error('HTTP 500'); };
  const bad = await opts.fetch(signal);
  assert.equal(bad.disk, null);
  assert.deepEqual(Object.keys(bad.channels), ['c'], 'the channel list still arrives');
  opts.render(bad);
  assert.equal(drawn.length, 2, 'the channels are drawn');
  assert.equal(disks[1], null, 'and the disk is told it is unknown');

  // An outage's toast carries the server words as its second line, and
  // recovery clears it by the sentence alone.
  opts.onOutage('toast', '無法取得頻道狀態，將持續重試…', 'disk on fire');
  assert.deepEqual(plain(shown), [['無法取得頻道狀態，將持續重試…', 'err', { sticky: true, detail: 'disk on fire' }]]);
  opts.onRecover();
  assert.deepEqual(cleared, ['無法取得頻道狀態，將持續重試…']);
  // The loss is the toast's to announce; the page's status region only resets,
  // then says the way back once. A recovery with no toast before it says nothing.
  assert.deepEqual(said, ['', 'gateway 已連線']);
  opts.onRecover();
  opts.onOutage('load-failed', '無法取得頻道狀態');
  opts.onRecover();
  assert.deepEqual(said, ['', 'gateway 已連線'], 'one announcement per loss, none for a load that never happened');
  opts.onOutage('toast', '無法取得頻道狀態，將持續重試…', '');
  opts.onRecover();
  assert.deepEqual(said, ['', 'gateway 已連線', '', 'gateway 已連線'], 'the next loss and recovery are announced again');
});

// Runs main.js on a page that keeps one element per id, with a poller that
// records its options and counts its calls.
function wiredPage(replaced = {}) {
  const els = {}, calls = { start: 0, now: 0 };
  const node = () => Object.assign(fakeEl(), { querySelector: () => null });
  const el = id => (els[id] ||= node());
  const document = Object.assign(fakeEl(), {
    getElementById: el, querySelector: node, querySelectorAll: () => [], documentElement: {}, createElement: fakeEl,
  });
  let opts = null;
  loadMain(document, pageGlobals(), {
    ...replaced,
    './dashboard.mjs': { createPoller: o => { opts = o; return { start: () => { calls.start++; }, now: () => { calls.now++; } }; } },
  });
  return { document, el, calls, opts };
}

test('an Export list that fails still lets the poll draw the channels, with the Exports given as null', async () => {
  const drawn = [], lists = [];
  const channels = { c: { config: {}, status: { running: false } } };
  const { opts } = wiredPage({
    './api.js': {
      listChannels: async () => channels,
      listExports: async () => { throw new Error('HTTP 500'); },
      getDisk: async () => diskAnswer([]),
    },
    './items.js': { renderItems: (...a) => drawn.push(a) },
    './exports.js': { renderExports: (...a) => lists.push(a) },
  });
  const got = await opts.fetch({});
  assert.equal(got.channels, channels);
  assert.equal(got.exports, null);
  opts.render(got);
  assert.equal(drawn.length, 1);
  assert.equal(drawn[0][1], channels);
  assert.equal(drawn[0][2], null);
  assert.equal(lists.length, 1);
  assert.equal(lists[0][0], null);
  assert.equal(lists[0][1], channels);
});

test('the poller is started once, is told whether the page is hidden at the time it asks, and shows the gateway\'s health', () => {
  const { document, el, calls, opts } = wiredPage();
  assert.equal(calls.start, 1);
  document.hidden = true;
  assert.equal(opts.isHidden(), true);
  document.hidden = false;
  assert.equal(opts.isHidden(), false);

  const shown = () => [el('gwStatus').dataset.state, el('gwText').textContent];
  opts.onHealth(false);
  assert.deepEqual(shown(), ['err', i18nNs.t('gwDown')]);
  opts.onHealth(true);
  assert.deepEqual(shown(), ['ok', i18nNs.t('gwOk')]);
});

test('start-up initialises the dialog once, the toast\'s close button clears the message, and a page that comes into view polls at once', () => {
  let dialogs = 0, cleared = 0;
  const { document, el, calls } = wiredPage({
    './dialog.js': { initDialog: () => { dialogs++; } },
    './toast.js': { clearMsg: () => { cleared++; } },
  });
  assert.equal(dialogs, 1);

  assert.equal(cleared, 0);
  el('msgClose').dispatch('click', {});
  assert.equal(cleared, 1);

  document.hidden = true;
  document.dispatch('visibilitychange', {});
  assert.equal(calls.now, 0);
  document.hidden = false;
  document.dispatch('visibilitychange', {});
  assert.equal(calls.now, 1);
});

test('a button that names an Export acts on that Export, in a channel or in the page\'s Export list; one that names none acts on its channel', () => {
  const acted = [];
  const { el } = wiredPage({
    './exports.js': {
      cancelExport: id => acted.push(['cancelExport', id]),
      deleteExport: id => acted.push(['deleteExport', id]),
      openExport: id => acted.push(['openExport', id]),
    },
  });
  const channel = { dataset: { channelId: 'c1' } };
  const click = (list, dataset, inside) => {
    const btn = { dataset, closest: sel => (sel === '[data-channel-id]' ? inside : null) };
    el(list).dispatch('click', { target: { closest: sel => (sel === '[data-action]' ? btn : null) } });
  };
  click('channelList', { action: 'export-cancel', exportId: 'e1' }, channel);
  click('orphanExports', { action: 'export-cancel', exportId: 'e2' }, null);
  click('orphanExports', { action: 'export-delete', exportId: 'e3' }, null);
  click('channelList', { action: 'export' }, channel);
  assert.deepEqual(acted, [['cancelExport', 'e1'], ['cancelExport', 'e2'], ['deleteExport', 'e3'], ['openExport', 'c1']]);
  click('orphanExports', { action: 'export' }, null);
  assert.equal(acted.length, 4);
});

test('a poll whose disk answer carries the gateway\'s default history gives the forms that default and the cleanup setting', () => {
  const given = [];
  const { opts } = wiredPage({
    './forms.js': { setHistoryDefault: (...a) => given.push(a) },
  });
  // A disk call that failed reaches render as null.
  opts.render({ channels: {}, exports: [], disk: null });
  assert.deepEqual(given, []);
  opts.render({ channels: {}, exports: [], disk: diskAnswer([], { history_default: DEF_ALL, cleanup: 'on_expire' }) });
  assert.deepEqual(plain(given), [plain([DEF_ALL, 'on_expire'])], 'the forms are given the default history and the cleanup setting');
});

test('a row\'s edit button opens the edit form for the channel of that row', () => {
  const opened = [], deleted = [];
  const { el } = wiredPage({
    './forms.js': { openEdit: id => opened.push(id), deleteChannel: id => deleted.push(id) },
  });
  const channel = { dataset: { channelId: 'c1' } };
  const btn = { dataset: { action: 'edit' }, closest: sel => (sel === '[data-channel-id]' ? channel : null) };
  el('channelList').dispatch('click', { target: { closest: sel => (sel === '[data-action]' ? btn : null) } });
  assert.deepEqual(opened, ['c1'], 'openEdit is called with the row\'s channel id');
  assert.deepEqual(deleted, []);
});

test('an Export list that arrives is what the poll gives the Exports rendering, with the channels', async () => {
  const lists = [];
  const channels = { c: { config: {}, status: { running: false } } };
  const jobs = [{ id: 'e1', channel_id: 'c' }];
  const { opts } = wiredPage({
    './api.js': {
      listChannels: async () => channels,
      listExports: async () => jobs,
      getDisk: async () => diskAnswer([]),
    },
    './exports.js': { renderExports: (...a) => lists.push(a) },
  });
  opts.render(await opts.fetch({}));
  assert.equal(lists.length, 1);
  assert.equal(lists[0][0], jobs, 'renderExports is given the list that arrived');
  assert.equal(lists[0][1], channels);
});

test('only a message, a notice and the status region are live: no element whose text follows a poll is', () => {
  const html = pageHTML();
  // The toast is the one aria-live; the low-space notice and the announcement
  // region are the only role=status.
  assert.deepEqual([...html.matchAll(/<[^>]*\baria-live="[^"]*"[^>]*>/g)].map(m => m[0].match(/id="(\w+)"/)[1]), ['msg']);
  assert.deepEqual([...html.matchAll(/<[^>]*\brole="status"[^>]*>/g)].map(m => m[0].match(/id="(\w+)"/)[1]), ['lowSpaceNote', 'announce']);
  for (const id of ['channelItemTpl', 'exportRowTpl', 'trackRowTpl', 'leftoverRowTpl']) {
    assert.doesNotMatch(templateHTML(html, id), /aria-live|role="(status|log|timer)"/, `${id} has a live region`);
  }
  assert.doesNotMatch(html.match(/<div class="gw-status"[^>]*>/)[0], /aria-live|role=/, 'the gateway state in the top bar is not live');
  assert.match(html, /<p class="vh" id="announce" role="status"><\/p>/);
});

// ── The channel list as rows: what a row and its detail hold ────────────────

// The text a figure cell shows: null when the cell is not shown.
const cellText = (v, cell, num, unit) => (v[cell].hidden ? null : `${v[num].text}${v[unit].text ? ` ${v[unit].text}` : ''}`);
// A row's figure cells, as the page shows them.
const rowOf = (status, cfg = {}) => {
  const v = itemView('c', cfg, status).refs;
  return {
    rate: cellText(v, 'cellRate', 'statRate', 'statRateU'),
    bw: cellText(v, 'cellBw', 'statBw', 'statBwU'),
    head: cellText(v, 'cellHead', 'progMain', 'progUnit'),
    bar: !v.cellHead.hidden && !v.progBar.hidden,
    stored: cellText(v, 'cellStored', 'statBytes', 'statBytesU'),
    up: v.rowUp.text,
    // The cells a phone leaves out, because they would only show a dash.
    none: ['cellRate', 'cellBw', 'cellHead', 'cellStored'].filter(c => !v[c].hidden && v[c].attrs && v[c].attrs['data-none'] === '').map(c => c.slice(4).toLowerCase()),
  };
};

test('a row holds, for each state, the figures that state has, and a dash for what the gateway did not send', () => {
  const ago = (3 * 3600 + 21 * 60 + 5) * 1000;
  const p = { segments_stored: 1200, bytes_stored: 5 * 1024 ** 3, segments_per_sec: 2, bytes_per_sec: 1048576, started_at: new Date(Date.now() - ago).toISOString() };
  const err = { stage: 'manifest', message: 'm' };
  const up = '3 小時 21 分';
  const cases = [
    ['live', { running: true, mode: 'live', progress: p },
      { rate: '2.0 段/秒', bw: '1.0 MiB/秒', head: null, bar: false, stored: '5.0 GiB', up, none: [] }],
    ['live with a source error', { running: true, mode: 'live', progress: { ...p, source_error: err } },
      { rate: '2.0 段/秒', bw: '1.0 MiB/秒', head: null, bar: false, stored: '5.0 GiB', up, none: [] }],
    ['live and idle', { running: true, mode: 'live', progress: { ...p, segments_per_sec: 0, bytes_per_sec: 0 } },
      { rate: '—', bw: '—', head: null, bar: false, stored: '5.0 GiB', up, none: ['rate', 'bw'] }],
    ['live, no progress sent', { running: true, mode: 'live' },
      { rate: '—', bw: '—', head: null, bar: false, stored: '—', up: '—', none: ['rate', 'bw', 'stored'] }],
    ['live, no start time sent', { running: true, mode: 'live', progress: { ...p, started_at: '' } },
      { rate: '2.0 段/秒', bw: '1.0 MiB/秒', head: null, bar: false, stored: '5.0 GiB', up: '—', none: [] }],
    ['downloading with a known total', { running: true, mode: 'static_ingesting', progress: { ...p, total_segments: 4000, total_known: true } },
      { rate: null, bw: null, head: '1,200 / 4,000 段（30%）', bar: true, stored: '5.0 GiB', up, none: [] }],
    ['downloading, total only a floor', { running: true, mode: 'static_ingesting', progress: { ...p, total_segments: 4000, total_known: true, total_capped: true } },
      { rate: null, bw: null, head: '1,200 / ≥4,000 段（來源數量過大，總數為下限）', bar: false, stored: '5.0 GiB', up, none: [] }],
    ['downloading with no known total', { running: true, mode: 'static_ingesting', progress: { ...p, bytes_stored: 2048 } },
      { rate: null, bw: null, head: '已處理 1,200 段 · 2.0 KiB', bar: false, stored: '2.0 KiB', up, none: [] }],
    ['transitioning', { running: true, mode: 'transitioning', progress: p },
      { rate: null, bw: null, head: '正在轉成 VOD…', bar: true, stored: '5.0 GiB', up, none: [] }],
    ['vod', { running: true, mode: 'vod', progress: { ...p, total_segments: 1200, total_known: true } },
      { rate: null, bw: null, head: '完成 · 1,200 段', bar: false, stored: '5.0 GiB', up, none: [] }],
    ['vod with fewer segments than its total', { running: true, mode: 'vod', progress: { ...p, total_segments: 1500, total_known: true } },
      { rate: null, bw: null, head: '完成 · 1,200 / 1,500 段', bar: false, stored: '5.0 GiB', up, none: [] }],
    ['vod, no progress sent', { running: true, mode: 'vod' },
      { rate: null, bw: null, head: '—', bar: false, stored: '—', up: '—', none: ['head', 'stored'] }],
    ['VOD failed', { running: true, mode: 'vod_failed', progress: p },
      { rate: '—', bw: '—', head: null, bar: false, stored: '5.0 GiB', up, none: ['rate', 'bw'] }],
    // What the directory holds on disk is the detail's, never the row's 已存.
    ['stopped', { running: false, stopped: true, mode: 'live', progress: p, disk: { data_bytes: 7 * 1024 ** 3, export_bytes: 1024 ** 3 } },
      { rate: '—', bw: '—', head: null, bar: false, stored: '—', up: '', none: ['rate', 'bw', 'stored'] }],
    ['failed to start', { running: false, stopped: false, disk: { data_bytes: 7 * 1024 ** 3, export_bytes: 1024 ** 3 } },
      { rate: '—', bw: '—', head: null, bar: false, stored: '—', up: '', none: ['rate', 'bw', 'stored'] }],
  ];
  for (const [name, status, want] of cases) assert.deepEqual(rowOf(status), want, name);
  // The whole headline is the cell's tooltip, for the one that is cut.
  const capped = view({ running: true, mode: 'static_ingesting', progress: { ...p, total_segments: 4000, total_known: true, total_capped: true } });
  assert.equal(capped.cellHead.attrs.title, '1,200 / ≥4,000 段（來源數量過大，總數為下限）');
});

test("a row's progress bar lies under its words at the cell's whole width, and is never a stub on a phone", () => {
  // Beside the words the bar had only what they left of the cell: 24px for an
  // ordinary count, and always 24px on a phone, where the cell is its words.
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8');
  const wide = css.slice(0, css.indexOf('@media (max-width: 1100px)'));
  const narrow = css.slice(css.indexOf('@media (max-width: 760px)'), css.indexOf('@media (max-width: 360px)'));
  assert.match(wide, /\n\.r-head \{ grid-column: span 2; display: flex; flex-direction: column; /, 'one over the other');
  assert.match(wide, /\n\.r-head \.prog-bar \{ order: 1; flex: none; \}/, 'the bar comes second and does not give way');
  assert.match(wide, /\n\.prog-bar \{ width: 100%; /, 'as wide as its cell');
  assert.doesNotMatch(css, /\.r-head \.prog-bar \{[^}]*width: auto/);
  assert.match(narrow, /\n  \.r-figs \.r-head \.prog-bar \{ min-width: 96px; \}/, 'the words of a phone row can be short');
  assert.doesNotMatch(narrow, /\.r-head \{[^}]*flex-direction/, 'and on a phone too it is under them');
  // Both are in the one cell, so the bar is as wide as that cell and no wider.
  const tpl = pageHTML();
  const cell = tpl.slice(tpl.indexOf('data-f="cellHead"'), tpl.indexOf('data-f="cellStored"'));
  assert.deepEqual(['data-f="progBar"', 'data-f="progMain"'].map(ref => [cell.split(ref).length, tpl.split(ref).length]), [[2, 2], [2, 2]]);
});

test("the per-track table's box hides its edge glow with the colour of the open row it sits in", () => {
  // The glow at an edge says there is more that way. Where there is none, a
  // cover that scrolls with the table lies over it, and a cover of any colour
  // but the row's own shows as a band down the edge of the table.
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8');
  const [, rowBg] = css.match(/\.ch-item\.open \{ background: (var\(--[\w-]+\)); \}/);
  const box = css.match(/\.tracks-scroll \{[^}]*\}/)[0];
  const layers = [...box.matchAll(/linear-gradient\(to (right|left), ([^,]+?)(?: \d+%)?, transparent\) (left|right) \/ \d+px 100% no-repeat (local|scroll)/g)].map(m => [m[3], m[2], m[4]]);
  assert.deepEqual(layers, [
    ['left', rowBg, 'local'], ['right', rowBg, 'local'],
    ['left', 'var(--scroll-glow)', 'scroll'], ['right', 'var(--scroll-glow)', 'scroll'],
  ]);
  // A detail, and so the table, is only ever shown in an open row.
  const tpl = pageHTML();
  assert.equal(tpl.split('tracks-scroll').length - 1, 1);
  assert.ok(tpl.indexOf('tracks-scroll') > tpl.indexOf('<div class="ch-detail" data-f="detail" hidden>') && tpl.indexOf('tracks-scroll') < tpl.indexOf('</article>'));
});

test("a detail takes the row's whole width: two halves on a wide screen, one column from 1100px down, and an Export on one line except on a phone", () => {
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8');
  const wide = css.slice(0, css.indexOf('@media (max-width: 1100px)'));
  const mid = css.slice(css.indexOf('@media (max-width: 1100px)'), css.indexOf('@media (max-width: 760px)'));
  const narrow = css.slice(css.indexOf('@media (max-width: 760px)'), css.indexOf('@media (max-width: 360px)'));
  assert.match(wide, /\.ch-detail \{\s*display: grid; grid-template-columns: minmax\(0, 5fr\) minmax\(0, 6fr\);/, 'what the channel does on the left, its lists on the right');
  assert.doesNotMatch(css, /\.ch-(detail|main|more)[^{]*\{[^}]*max-width/, 'nothing in it is held to a narrow column');
  assert.match(mid, /\.ch-detail \{ grid-template-columns: minmax\(0, 1fr\); \}/, 'one under the other where two halves do not fit');
  // The first list has a line above it only when it comes under the rest.
  assert.match(wide, /\.ch-more > :nth-child\(1 of :not\(\[hidden\]\)\) \{ padding-top: 0; border-top: none; \}/);
  assert.match(mid, /\.ch-more > :nth-child\(1 of :not\(\[hidden\]\)\) \{ padding-top: 10px; border-top: 1px solid var\(--border-subtle\); \}/);
  // The two halves are the detail's only children, so every ref is in one of them.
  const tpl = pageHTML();
  const detail = tpl.slice(tpl.indexOf('<div class="ch-detail"'), tpl.indexOf('</article>'));
  const depth1 = [];
  let depth = 0;
  for (const m of detail.matchAll(/<(\/?)(div|details|p|span|button|form|table|ul|progress|a)\b([^>]*)>/g)) {
    if (m[1]) { depth--; continue; }
    if (depth === 1) depth1.push((m[3].match(/class="([^" ]+)/) || [])[1]);
    depth++;
  }
  assert.deepEqual(depth1, ['ch-main', 'ch-more']);
  assert.match(wide, /\.export-row \{\s*display: grid; grid-template-columns: minmax\(0, 1fr\) auto auto; grid-template-areas: "main meta btns" "error error error";/, 'an Export is one line, its error under it');
  for (const [sel, area] of [['.export-main', 'main'], ['.export-meta', 'meta'], ['.export-btns', 'btns'], ['.export-row > .note', 'error']]) {
    assert.match(wide, new RegExp(`${sel.replace(/[.>]/g, '\\$&')} \\{ grid-area: ${area};`), sel);
  }
  assert.match(narrow, /\.export-row \{ grid-template-columns: minmax\(0, 1fr\); grid-template-areas: "main" "meta" "error" "btns";/, 'stacked on a phone, the buttons last');
});

test('a row shows the title, and the id only beside a title; a channel without one is its id', () => {
  const v = cfg => itemView('abc', cfg, { running: true, mode: 'live' }).refs;
  assert.deepEqual([v({ title: 'News' }).title.text, v({ title: 'News' }).id.text, v({ title: 'News' }).id.hidden], ['News', 'abc', false]);
  assert.deepEqual([v({}).title.text, v({}).id.hidden], ['abc', true]);
  assert.deepEqual([v({ title: '' }).title.text, v({ title: '' }).id.hidden], ['abc', true]);
  // The detail carries the id too, for the widths where the row has none; CSS
  // shows one of the two, and a channel without a title keeps it in both.
  for (const c of [{ title: 'News' }, {}]) assert.deepEqual([v(c).detailId.text, v(c).detailId.hidden], ['abc', undefined]);
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8');
  const wide = css.slice(0, css.indexOf('@media (max-width: 1100px)'));
  const mid = css.slice(css.indexOf('@media (max-width: 1100px)'), css.indexOf('@media (max-width: 760px)'));
  assert.match(wide, /\.d-id \{ display: none;/, 'over 1100px the detail has no id');
  assert.match(mid, /\.ch-id[^{]*\{ display: none; \}/, 'up to 1100px the row has no id');
  assert.match(mid, /\.d-id \{ display: inline-flex; \}|\.d-src \.tag, \.d-id \{ display: inline-flex; \}/, 'and the detail has it');
  assert.match(css, /\.ch-id \{[^}]*flex: 0 1000000 auto/, 'the id shrinks before the title');
  assert.match(css, /\.ch-item\.open \.ch-title \{ white-space: normal;/, 'an open row shows its title whole');
  assert.match(css, /\.ch-item\.open \.ch-id \{ flex: 0 0 100%;/, 'an open row keeps its id, whole, under the title');
  assert.match(css, /\.ch-title \{ display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/, 'a closed one is a single line');
  // On a narrow screen the state shares its column with the buttons under it,
  // which are wider than most tags: the tag keeps to the row's edge.
  const narrow = css.slice(css.indexOf('@media (max-width: 760px)'), css.indexOf('@media (max-width: 360px)'));
  assert.match(narrow, /\.r-state \{ grid-area: state; justify-content: flex-end; \}/, 'a narrow row ends its state tag at its edge');
  assert.match(narrow, /\.ch-item\.open \.r-state \{ align-self: start; min-height: calc\(1\.45em \+ 16px\); \}/, 'and an open one keeps it beside the first line of a wrapped title');
  // A channel that is not running has no figures to give a second line to:
  // its tag and its button share the first, and the gap between them belongs
  // to the button, so a row without one still ends its tag at the edge.
  const idle = '\\.ch-item\\[data-group="stopped"\\]';
  assert.match(narrow, new RegExp(`${idle} \\.ch-row \\{ grid-template-columns: minmax\\(0, 1fr\\) auto auto; grid-template-areas: "name state act"; column-gap: 0; \\}`), 'a narrow row that is not running is one line');
  assert.match(narrow, new RegExp(`${idle} \\.r-figs \\{ display: none; \\}`));
  assert.match(narrow, new RegExp(`${idle} \\.r-act \\.btn \\{ margin-left: 10px; \\}`));
  assert.match(narrow, new RegExp(`${idle}\\.open \\.r-act \\{ align-self: start; \\}`), 'open, its button stays beside the first line too');
  assert.equal(itemView('abc', {}, { running: false, stopped: true }).root.group, 'stopped', 'the group the rule goes by');
  // A row's button is --h-lg tall and --h-touch to hit: the area around it is
  // measured from inside its 1px border.
  assert.match(narrow, /\.r-act \.btn \{ height: var\(--h-lg\); position: relative; \}/);
  assert.match(narrow, /\.r-act \.btn::before \{ content: ""; position: absolute; inset: calc\(\(var\(--h-lg\) - var\(--h-touch\)\) \/ 2 - 1px\); \}/);
  assert.match(css, /\.btn \{[^}]*border: 1px solid/, 'the border that inset allows for');
  // In a closed 需要處理 row the remedy is right above 播放, a row gap apart:
  // its margin makes the distance two insets, so neither takes the other's taps.
  assert.match(narrow, /\.ch-item\[data-group="attention"\] \.ch-row \{ row-gap: 4px;/);
  assert.match(narrow, /\.ch-item\[data-group="attention"\]:not\(\.open\) \.r-act > \[data-f="primaryBtn"\] \{ margin-bottom: 4px; \}/);
});

test('a row counts the sentences of its detail warnings, for 正常 and 未執行 rows only', () => {
  const warn = (text = 'w') => ({ kind: 'malformed', message: text });
  const over = { mode: 'limited', over_limit: true };
  const hold = { reason: 'low_disk_space', since: '2026-12-08T10:15:00Z' };
  const seg = { stage: 'fetch', message: 'm' };
  const failure = { message: 'm', at: '2026-12-14T10:15:00Z' };
  const live = (extra, progress = {}) => ({ running: true, mode: 'live', progress, ...extra });
  const cases = [
    ['none', live({}), 0],
    ['a segment error', live({}, { last_segment_error: seg }), 1],
    ['VOD warnings are one sentence however many there are', { running: true, mode: 'vod', vod_warnings: ['a', 'b', 'c'] }, 1],
    ['each decrypt warning is a sentence', live({ decrypt_warnings: [warn(), warn(), warn()] }), 3],
    ['a held ingest', live({ ingest_hold: hold }), 1],
    ['a failed start', { running: false, start_failure: failure }, 1],
    ['a failed start with notes it cannot have beside it', { running: false, start_failure: failure, vod_warnings: ['a'], decrypt_warnings: [warn()] }, 1],
    ['a running channel ignores a failed start', live({ start_failure: failure }), 0],
    ['history over its limit', live({ history: over }), 1],
    ['a limited history under its limit', live({ history: { mode: 'limited', over_limit: false } }), 0],
    ['all of them', live({ vod_warnings: ['a', 'b'], decrypt_warnings: [warn(), warn()], ingest_hold: hold, history: over }, { last_segment_error: seg }), 6],
    ['a stopped channel shows no warning it cannot have', { running: false, stopped: true, vod_warnings: ['a'], decrypt_warnings: [warn()] }, 0],
    ['an error is not a warning', live({}, { source_error: { stage: 'manifest', message: 'm' } }), 0],
  ];
  for (const [name, status, n] of cases) {
    const refs = view(status);
    const w = refs.warnCount;
    // A source error puts the channel in 需要處理, where the sentence stands in.
    const attention = !!status.progress?.source_error;
    assert.deepEqual([w.hidden, w.text], [n === 0 || attention, `${n} 則警告`], name);
    // The row says no more than the detail's notes hold.
    const shown = k => {
      assert.ok(refs[k], `${name}: the view writes ${k}`);
      return !refs[k].hidden;
    };
    const notes = ['segError', 'vodWarning', 'decryptWarning'].reduce((sum, k) => sum + (shown(k) ? refs[k].entries.length : 0), 0)
      + (shown('ingestHold') ? 1 : 0) + (shown('startFailure') ? 1 : 0) + (shown('historyOver') ? 1 : 0);
    assert.equal(notes, n, `${name}: the notes of the detail`);
  }
  // A channel in 需要處理 says its sentence instead, though its detail has the warnings.
  const degraded = view(live({ decrypt_warnings: [warn()] }, { source_error: { stage: 'manifest', message: 'm' } }));
  assert.deepEqual([degraded.warnCount.hidden, degraded.warnCount.text], [true, '1 則警告']);
  assert.equal(view({ running: true, mode: 'vod_failed', vod_warnings: ['a'] }).warnCount.hidden, true);
  // A 未執行 row shows its count.
  assert.equal(view({ running: false, ingest_hold: hold }).warnCount.hidden, false);
});

test('every state of a channel writes the same refs; with no news of the Exports only theirs are left out', () => {
  const err = { stage: 'manifest', message: 'm' };
  const seg = { stage: 'fetch', rep_id: 'v', seg_no: 4, message: 'm' };
  const troubled = { source_error: err, last_segment_error: seg };
  const p = { segments_stored: 5, bytes_stored: 2048, segments_per_sec: 2, bytes_per_sec: 100 };
  const warnings = { vod_warnings: ['a'], decrypt_warnings: [{ kind: 'malformed', message: 'w' }] };
  const failure = { message: 'm', at: '2026-12-14T10:15:00Z' };
  const running = (mode, progress, extra = {}) => ({ running: true, mode, progress, actions: ['restart', 'stop'], ...extra });
  const ingest = (extra, more = {}) => running('static_ingesting', { ...p, total_segments: 10, total_known: true, ...extra }, more);
  const states = [
    ['stopped by the operator', { running: false, stopped: true }],
    ['not running after a failed start', { running: false, start_failure: failure }],
    ['not running, with warnings and errors in its status', { running: false, stopped: true, progress: { ...p, ...troubled }, ...warnings }],
    ['running with no progress', running('live')],
    ['running with no progress, with warnings', running('live', undefined, warnings)],
    ['ingest with no progress', running('static_ingesting')],
    ['failed build with no progress', running('vod_failed', undefined, warnings)],
    ['live', running('live', p)],
    ['live with errors and warnings', running('live', { ...p, ...troubled }, warnings)],
    ['ingest with a known total', ingest({})],
    ['ingest with a known total, errors and warnings', ingest(troubled, warnings)],
    ['ingest with a capped total', ingest({ total_capped: true })],
    ['ingest with a capped total and errors', ingest({ total_capped: true, ...troubled }, warnings)],
    ['ingest with an unknown total', ingest({ total_known: false })],
    ['ingest with an unknown total and errors', ingest({ total_known: false, ...troubled }, warnings)],
    ['transitioning', running('transitioning', p)],
    ['transitioning with errors and warnings', running('transitioning', { ...p, ...troubled }, warnings)],
    ['vod', running('vod', p)],
    ['vod with errors and warnings', running('vod', { ...p, ...troubled }, warnings)],
    ['failed build', running('vod_failed', p)],
    ['failed build with errors and warnings', running('vod_failed', { ...p, ...troubled }, warnings)],
  ];
  const names = (status, exports) => Object.keys(itemView('c', {}, status, exports).refs).sort();
  const all = names(states[0][1], []);
  for (const name of ['sourceError', 'segError', 'vodWarning', 'decryptWarning', 'exportLine', 'exportBar', 'diskData', 'exportsBox', 'exportsSummary']) {
    assert.ok(all.includes(name), name);
  }
  const without = all.filter(name => name !== 'exportsBox' && name !== 'exportsSummary');
  for (const [state, status] of states) {
    const empty = Object.entries(itemView('c', {}, status, []).refs).filter(([, ref]) => !Object.keys(ref).length).map(([name]) => name);
    assert.deepEqual(empty, [], `${state}: every ref has something to write`);
    assert.deepEqual(names(status, []), all, state);
    assert.deepEqual(names(status, undefined), without, `${state}, no news of the Exports`);
  }
});

test('each mode writes its own headline', () => {
  const p = { segments_stored: 5, total_segments: 10, total_known: true, bytes_stored: 2048, segments_per_sec: 2, bytes_per_sec: 100 };
  for (const [mode, extra, want] of [
    ['live', {}, ['', '', true]],
    ['static_ingesting', {}, ['5 / 10', '段（50%）', false]],
    ['static_ingesting', { total_capped: true }, ['5 / ≥10', '段（來源數量過大，總數為下限）', true]],
    ['static_ingesting', { total_known: false }, ['已處理 5', '段 · 2.0 KiB', true]],
    ['transitioning', {}, ['正在轉成 VOD…', '', false]],
    ['vod', {}, ['完成 · 5', '/ 10 段', true]],
    ['vod_failed', {}, ['轉成 VOD 失敗，可以重試', '', true]],
  ]) {
    const refs = view({ running: true, mode, progress: { ...p, ...extra } });
    assert.deepEqual([refs.progMain.text, refs.progUnit.text, refs.progBar.hidden], want, `${mode} ${JSON.stringify(extra)}`);
  }
});

test('a status that names no mode is read as live: its view, the summary and the sort', () => {
  const { summarize, groupChannels, sortGroups } = itemViewModule;
  const bare = rate => ({ running: true, actions: ['restart', 'stop'], progress: { segments_stored: 5, segments_per_sec: rate, bytes_per_sec: rate, bytes_stored: 1 } });
  assert.deepEqual(itemView('c', {}, bare(1), []), itemView('c', {}, { ...bare(1), mode: 'live' }, []));
  const data = { a: { config: {}, status: bare(1) }, b: { config: {}, status: { ...bare(2), mode: 'live' } } };
  assert.equal(summarize(data).live, 2);
  assert.deepEqual(plain(sortGroups(groupChannels(data), data, { key: 'rate', dir: 'asc' }))[0].ids, ['a', 'b']);
});

test('the errors of a running channel leave the page when it stops, or has no progress to send', () => {
  const nodes = itemTemplates(pageHTML());
  const items = domHarness('items.js', { document: { getElementById: id => nodes[id], createElement: fakeEl }, imports: itemsImports, ...syncTimers });
  const list = fakeEl();
  const draw = status => items.renderItems(list, plain({ c: { config: { title: 'T' }, status } }), null);
  const ref = name => list.children.find(c => c.dataset.channelId === 'c').querySelectorAll().find(r => r.dataset.f === name);
  const hold = { reason: 'low_disk_space', since: '2026-12-08T10:15:00Z' };
  const failing = { running: true, mode: 'live', progress: {
    source_error: { stage: 'manifest', message: 'm' }, last_segment_error: { stage: 'fetch', message: 'm' },
  } };
  // The sentences the detail's warning notes show: one per entry, one for a note of plain text.
  const sentences = () => ['segError', 'vodWarning', 'decryptWarning', 'ingestHold', 'startFailure', 'historyOver']
    .map(ref).filter(el => !el.hidden).reduce((sum, el) => sum + (el.children.length || 1), 0);
  for (const [what, next] of [
    ['stopped', { running: false, stopped: true, ingest_hold: hold }],
    ['running with no progress', { running: true, mode: 'live', ingest_hold: hold }],
  ]) {
    draw(failing);
    assert.deepEqual([ref('sourceError').hidden, ref('segError').hidden, ref('warnCount').textContent, sentences()], [false, false, '1 則警告', 1],
      `${what}: before, both notes show`);
    draw(next);
    assert.deepEqual([ref('sourceError').hidden, ref('segError').hidden], [true, true], what);
    assert.deepEqual([ref('warnCount').hidden, ref('warnCount').textContent, sentences()], [false, '1 則警告', 1],
      `${what}: the row counts the hold, which is all the detail shows`);
  }
});

test('a row in 需要處理 says one sentence: the source error, else the VOD warning, else the headline', () => {
  const srcErr = { stage: 'manifest', message: '<server words>' };
  const note = status => { const r = view(status).rowNote; return [r.hidden, r.text]; };
  const manifest = '來源異常：無法讀取來源的 MPD，gateway 會持續重試。';
  assert.deepEqual(note({ running: true, mode: 'live', progress: { source_error: srcErr } }), [false, manifest], 'the sentence, not the server words');
  assert.deepEqual(note({ running: true, mode: 'live', progress: { source_error: { stage: 'playlist', message: 'm' } } }),
    [false, '來源異常：無法讀取來源的播放清單，gateway 會持續重試。']);
  // The source error wins over the VOD warning.
  assert.deepEqual(note({ running: true, mode: 'vod_failed', vod_warnings: ['a', 'b'], progress: { source_error: srcErr } }), [false, manifest]);
  // A failed build: the first sentence of the VOD warning note.
  assert.deepEqual(note({ running: true, mode: 'vod_failed', vod_warnings: ['a', 'b'] }), [false, '轉成 VOD 失敗，過程中有 2 個問題。']);
  // Without warnings: the headline of the state, with or without progress.
  assert.deepEqual(note({ running: true, mode: 'vod_failed', progress: { segments_stored: 5 } }), [false, '轉成 VOD 失敗，可以重試']);
  assert.deepEqual(note({ running: true, mode: 'vod_failed' }), [false, '轉成 VOD 失敗，可以重試']);
  // Only a channel that needs someone has one.
  assert.deepEqual(note({ running: true, mode: 'live' }), [true, '']);
  assert.deepEqual(note({ running: true, mode: 'vod', vod_warnings: ['a'] }), [true, '']);
  assert.deepEqual(note({ running: false, stopped: true }), [true, '']);
});

test('the detail has the history line only when it says more than the default, and Export only when it holds bytes', () => {
  const hist = (extra = {}) => ({ mode: 'limited', max_age_seconds: 3600, ...extra });
  const refsOf = (cfg, status) => itemView('c', cfg, status).refs;
  const shown = (cfg, history) => !refsOf(cfg, { running: true, mode: 'live', history }).historyBox.hidden;
  assert.equal(shown({}, { mode: 'all' }), false, 'the default says nothing');
  assert.equal(shown({}, undefined), false);
  assert.equal(shown({ history: '' }, { mode: 'window' }), false, 'a window nobody chose');
  assert.equal(shown({ history: 'window' }, { mode: 'window' }), true, 'its own history');
  assert.equal(shown({ history: 'limited' }, hist()), true);
  assert.equal(shown({}, hist({ trimmed_files: 3, trimmed_bytes: 10 })), true, 'something was trimmed');
  assert.equal(shown({}, hist({ trimmed_files: 0 })), false);
  assert.equal(shown({}, hist({ over_limit: true })), true, 'over its limit');
  assert.equal(refsOf({}, { running: true, mode: 'live', history: { mode: 'all' } }).historyLine.text, '全部保留', 'the text is still written');

  const exportBox = disk => view(diskStatus({ disk })).diskExportBox;
  assert.deepEqual(exportBox({ data_bytes: 5, export_bytes: 0 }), { hidden: true });
  assert.deepEqual(exportBox({ data_bytes: 5, export_bytes: 1 }), { hidden: false });
  assert.deepEqual(view(diskStatus()).diskExportBox, { hidden: true }, 'unmeasured: 計算中, and the Export figure is written hidden');
});

test('the row carries the remedy and 播放, the detail everything else, in every state', () => {
  const A = (...a) => a;
  const cases = [
    // status, row buttons, detail buttons
    [{ running: true, mode: 'live', progress: {}, actions: A('restart', 'stop', 'transition_to_vod') }, ['play'], ['stop']],
    [{ running: true, mode: 'live', progress: { source_error: { stage: 's', message: 'm' } }, actions: A('restart', 'stop') }, ['restart 重啟', 'play'], ['stop']],
    [{ running: true, mode: 'vod_failed', progress: {}, actions: A('restart', 'transition_to_vod') }, ['vod 重試', 'play'], []],
    [{ running: true, mode: 'vod', progress: {}, actions: A('restart', 'stop', 'export') }, ['play'], ['stop', 'export 匯出']],
    [{ running: false, stopped: true, actions: A('restart') }, ['restart 啟動'], []],
    [{ running: false, stopped: false, actions: A() }, [], []],
  ];
  for (const [status, row, detail] of cases) {
    const v = view(status);
    const name = `${status.mode}${status.running ? '' : ' stopped'}`;
    const label = b => `${b.attrs['data-action']} ${b.text}`;
    assert.deepEqual([!v.primaryBtn.hidden && label(v.primaryBtn), !v.playLink.hidden && 'play'].filter(Boolean), row, `${name}: row`);
    assert.deepEqual([!v.stopBtn.hidden && 'stop', !v.detailPrimaryBtn.hidden && label(v.detailPrimaryBtn)].filter(Boolean), detail, `${name}: detail`);
  }
});

test('channels sort by a column inside each group: each column both ways, back to the default, and a dash last', () => {
  const { sortGroups, nextSort, ariaSort, DEFAULT_SORT, groupChannels } = itemViewModule;
  const live = (title, rate, bw, stored) => ({ config: { title }, status: { running: true, mode: 'live', progress: { segments_per_sec: rate, bytes_per_sec: bw, bytes_stored: stored } } });
  const off = title => ({ config: { title }, status: { running: false, stopped: true } });
  const data = {
    a: live('Charlie', 1, 300, 10),
    b: live('Alpha', 3, 100, 30),
    c: live('Bravo', 2, 200, 20),
    d: { config: { title: 'Delta' }, status: { running: true, mode: 'vod', progress: { bytes_stored: 25 } } },
    e: live('Idle', 0, 0, 5),
    s2: off('Zulu'), s1: off('Yankee'),
    // Running without a progress report yet: no figure, and no throw.
    n: { config: { title: 'Nop' }, status: { running: true, mode: 'live' } },
    // Not running, with the last progress it had: its cells are dashes, so it has no value.
    s3: { config: { title: 'Xray' }, status: { running: false, stopped: true, progress: { segments_per_sec: 9, bytes_per_sec: 9, bytes_stored: 99 } } },
  };
  const order = sort => plain(sortGroups(groupChannels(data), data, sort)).map(g => `${g.key}:${g.ids.join(',')}`);
  const asc = key => ({ key, dir: 'asc' }), desc = key => ({ key, dir: 'desc' });
  // By id, the default: the groups as given.
  assert.deepEqual(order(DEFAULT_SORT), ['healthy:a,b,c,d,e,n', 'stopped:s1,s2,s3']);
  // By the name shown: Alpha b, Bravo c, Charlie a, Delta d, Idle e; and Yankee s1, Zulu s2.
  assert.deepEqual(order(asc('name')), ['healthy:b,c,a,d,e,n', 'stopped:s3,s1,s2']);
  assert.deepEqual(order(desc('name')), ['healthy:n,e,d,a,c,b', 'stopped:s2,s1,s3']);
  // A figure: only a channel whose cell shows one has a value; the rest, and a
  // dash, come after the figures whichever way the column goes, in id order.
  assert.deepEqual(order(asc('rate')), ['healthy:a,c,b,d,e,n', 'stopped:s1,s2,s3']);
  assert.deepEqual(order(desc('rate')), ['healthy:b,c,a,d,e,n', 'stopped:s1,s2,s3']);
  assert.deepEqual(order(asc('bw')), ['healthy:b,c,a,d,e,n', 'stopped:s1,s2,s3']);
  assert.deepEqual(order(desc('bw')), ['healthy:a,c,b,d,e,n', 'stopped:s1,s2,s3']);
  assert.deepEqual(order(asc('stored')), ['healthy:e,a,c,d,b,n', 'stopped:s1,s2,s3']);
  assert.deepEqual(order(desc('stored')), ['healthy:b,d,c,a,e,n', 'stopped:s1,s2,s3']);
  // The input is not changed.
  const groups = groupChannels(data);
  const before = JSON.stringify(groups);
  sortGroups(groups, data, desc('stored'));
  assert.equal(JSON.stringify(groups), before);

  // The click cycle, and what the header says of each column.
  let s = DEFAULT_SORT;
  const seen = [];
  for (let i = 0; i < 3; i++) { s = nextSort(s, 'rate'); seen.push(`${s.key}/${s.dir}`); }
  assert.deepEqual(seen, ['rate/asc', 'rate/desc', '/']);
  assert.deepEqual(plain(nextSort(asc('rate'), 'bw')), { key: 'bw', dir: 'asc' }, 'another column starts ascending');
  assert.deepEqual(plain(nextSort(desc('rate'), 'bw')), { key: 'bw', dir: 'asc' });
  assert.deepEqual(['rate', 'bw'].map(k => ariaSort(desc('rate'), k)), ['descending', 'none']);
  assert.equal(ariaSort(asc('rate'), 'rate'), 'ascending');
  assert.equal(ariaSort(DEFAULT_SORT, 'rate'), 'none');
});

test('names sort in zh-Hant collation, and a tie keeps the id order', () => {
  const { sortGroups, groupChannels } = itemViewModule;
  const titles = ['新聞台', '兒童台', '音樂台', 'apple', 'Banana', '體育台'];
  const data = Object.fromEntries(titles.map((t, i) => [`id${i}`, { config: { title: t }, status: { running: true, mode: 'live' } }]));
  const sorted = plain(sortGroups(groupChannels(data), data, { key: 'name', dir: 'asc' }))[0].ids.map(id => data[id].config.title);
  assert.deepEqual(sorted, [...titles].sort((a, b) => a.localeCompare(b, 'zh-Hant')));
  assert.notDeepEqual(sorted, [...titles].sort((a, b) => a.localeCompare(b, 'en')), 'the order is zh-Hant, not the root collation');
  assert.notDeepEqual(sorted, [...titles].sort(), 'and not code point order');
  const same = { b: { config: { title: 'X' }, status: { running: true, mode: 'live' } }, a: { config: { title: 'X' }, status: { running: true, mode: 'live' } } };
  for (const dir of ['asc', 'desc']) {
    assert.deepEqual(plain(sortGroups(groupChannels(same), same, { key: 'name', dir }))[0].ids, ['a', 'b'], dir);
  }
});

// ── The channel list as rows: opening, sorting and filtering on the page's own code ──

// The channel list's element: of the selectors, only items.js's own for the
// placeholders is answered. Setting the text of a real element drops its
// children.
function fakeList() {
  const list = fakeEl();
  list.querySelectorAll = sel => list.children.filter(c => sel === '.empty' && String(c.className).startsWith('empty'));
  Object.defineProperty(list, 'textContent', { get: () => '', set: () => { list.children = []; } });
  return list;
}

// items.js and main.js on one fake document, with the real templates of
// index.html. A target for a click has a closest() that answers for the
// selectors it is asked: a button or a link, or nothing.
function rowsPage({ api = {}, confirm = async () => true, timers = syncTimers } = {}) {
  const html = pageHTML();
  const tpls = itemTemplates(html);
  const els = {};
  const list = fakeList();
  const node = id => (els[id] ||= Object.assign(fakeEl(), { querySelector: () => null, value: '' }));
  const document = {
    hidden: false, activeElement: null, addEventListener() {}, querySelectorAll: () => [], documentElement: {},
    getElementById: id => (tpls[id] || (id === 'channelList' ? list : node(id))),
    querySelector: () => node('any'), createElement: fakeEl,
  };
  const items = domHarness('items.js', { document, imports: itemsImports, ...timers });
  // The column header: four sort buttons.
  const header = node('channelCols');
  header.hidden = true;
  const buttons = ['name', 'rate', 'bw', 'stored'].map(key => Object.assign(fakeEl('button'), {
    dataset: { sort: key }, attrs: { 'aria-sort': 'none' },
    querySelector: () => buttons.dirs[key],
  }));
  buttons.dirs = Object.fromEntries(buttons.map(b => [b.dataset.sort, fakeEl('span')]));
  header.querySelectorAll = () => buttons;
  const noop = () => {};
  let opts = null, polls = 0;
  const said = [];
  loadMain(document, pageGlobals(), {
    './api.js': whole(api),
    './items.js': whole(items),
    './dashboard.mjs': { createPoller: o => { opts = o; return { start: noop, now: () => { polls++; } }; } },
    './dialog.js': { confirmAction: confirm },
    './toast.js': { showMsg: (...a) => said.push(a) },
  });
  const poll = (channels, disk = null) => opts.render({ channels: plain(channels), exports: [], disk });
  const root = id => list.children.find(c => c.dataset.channelId === id);
  const ref = (id, name) => root(id).querySelectorAll().find(r => r.dataset.f === name);
  const order = () => list.children.map(c => c.dataset.channelId ?? `[${c.dataset.group}]`);
  const target = tag => ({ closest: sel => (sel.split(',').map(s => s.trim()).includes(tag) ? { tag } : null) });
  const plainTarget = target('none');
  const click = (id, name, t = plainTarget) => ref(id, name).dispatch('click', { target: t });
  const isOpen = id => ({ expanded: ref(id, 'toggle').attrs['aria-expanded'], detailHidden: ref(id, 'detail').hidden, cls: root(id).classList.contains('open'), state: items.isOpen(id) });
  const chip = name => items.filterBy({ chip: name });
  const search = query => items.filterBy({ query });
  return { said, refreshes: () => polls, document, items, list, node, header, buttons, poll, root, ref, order, click, isOpen, chip, search, target };
}

const liveCh = (title, rate, extra = {}) => ({ config: { title }, status: { running: true, mode: 'live', actions: ['restart', 'stop'], progress: { segments_per_sec: rate, bytes_per_sec: rate * 1000, bytes_stored: rate * 10 }, ...extra } });
const rowsData = (rates = {}) => ({
  a: liveCh('Alpha', rates.a ?? 1), b: liveCh('Bravo', rates.b ?? 3), c: liveCh('Charlie', rates.c ?? 2),
  v: { config: { title: 'Vod' }, status: { running: true, mode: 'vod', actions: ['export'], progress: { bytes_stored: 5 } } },
  z: { config: { title: 'Zed' }, status: { running: false, stopped: true, actions: ['restart'] } },
});

test('a row opens and closes on its toggle, which names its detail and says whether it is open', () => {
  const page = rowsPage();
  page.poll(rowsData());
  const { ref } = page;
  assert.deepEqual(page.isOpen('a'), { expanded: 'false', detailHidden: true, cls: false, state: false }, 'closed to start with');
  assert.ok(ref('a', 'detail').id, 'the detail has an id');
  assert.equal(ref('a', 'toggle').attrs['aria-controls'], ref('a', 'detail').id, 'and the toggle names it');
  assert.notEqual(ref('a', 'detail').id, ref('b', 'detail').id, 'one id per channel');
  page.click('a', 'toggle', page.target('button'));
  assert.deepEqual(page.isOpen('a'), { expanded: 'true', detailHidden: false, cls: true, state: true });
  assert.deepEqual(page.isOpen('b'), { expanded: 'false', detailHidden: true, cls: false, state: false }, 'the others stay as they are');
  page.click('b', 'toggle', page.target('button'));
  assert.equal(page.isOpen('a').state && page.isOpen('b').state, true, 'several can be open');
  page.click('a', 'toggle', page.target('button'));
  assert.deepEqual(page.isOpen('a'), { expanded: 'false', detailHidden: true, cls: false, state: false });
});

test('a click on the row toggles it, unless it lands on a button or a link', () => {
  const page = rowsPage();
  page.poll(rowsData());
  page.click('a', 'row');
  assert.equal(page.isOpen('a').state, true, 'a click on the row itself');
  page.click('a', 'row');
  assert.equal(page.isOpen('a').state, false);
  for (const tag of ['button', 'a']) {
    page.click('a', 'row', page.target(tag));
    assert.equal(page.isOpen('a').state, false, `a click that lands on ${tag === 'a' ? 'a link' : 'a button'} does not toggle`);
  }
  // The toggle's own click is its own: the row's handler leaves it alone, so it toggles once.
  page.ref('a', 'toggle').dispatch('click', { target: page.target('button') });
  page.ref('a', 'row').dispatch('click', { target: page.target('button') });
  assert.equal(page.isOpen('a').state, true);
});

test('an open row stays open through a poll, a filter, a re-sort and a move to another group, and is forgotten when its channel goes', () => {
  const page = rowsPage();
  page.poll(rowsData());
  page.click('a', 'toggle', page.target('button'));
  page.click('v', 'toggle', page.target('button'));
  const open = id => page.isOpen(id);
  const stays = (what, id = 'a') => assert.deepEqual(open(id), { expanded: 'true', detailHidden: false, cls: true, state: true }, what);

  page.poll(rowsData({ a: 9 }));
  stays('a poll with other figures');
  const detail = page.ref('a', 'detail');
  page.poll(rowsData({ a: 9 }));
  assert.equal(page.ref('a', 'detail'), detail, 'the same element');

  page.chip('stopped');
  assert.equal(page.root('a').hidden, true, 'filtered out, row and detail together');
  assert.equal(page.root('v').hidden, true);
  stays('a filter that hides it');
  page.chip('all');
  assert.equal(page.root('a').hidden, false);
  stays('shown again');
  page.search('zzz');
  assert.equal(page.root('a').hidden, true);
  page.search('');
  stays('a search that hid it');
  stays('another open row', 'v');

  page.header.dispatch('click', { target: { closest: () => page.buttons[1] } });
  assert.deepEqual(page.order().slice(0, 5), ['[healthy]', 'c', 'b', 'a', 'v'], 'sorted by rate, ascending');
  stays('a sort');

  // It moves to another group: its source fails, so it needs someone.
  const data = rowsData({ a: 9 });
  data.a.status.progress.source_error = { stage: 'manifest', message: 'm' };
  page.poll(data);
  assert.equal(page.root('a').dataset.group, 'attention');
  assert.equal(page.order()[0], '[attention]');
  assert.equal(page.order()[1], 'a');
  stays('a move to another group');

  // Its channel goes, and comes back: closed.
  const gone = rowsData();
  delete gone.a;
  page.poll(gone);
  assert.equal(page.root('a'), undefined);
  assert.equal(page.items.isOpen('a'), false, 'forgotten');
  page.poll(rowsData());
  assert.deepEqual(open('a'), { expanded: 'false', detailHidden: true, cls: false, state: false }, 'a channel that returns is closed');
  stays('a channel that stayed', 'v');
  // And with no channel at all, nothing is remembered.
  page.poll({});
  page.poll(rowsData());
  assert.equal(page.items.isOpen('v'), false);
});

test('closing a row while the focus is in its detail moves the focus to its toggle; opening moves none', () => {
  const page = rowsPage();
  page.poll(rowsData());
  const toggle = page.ref('a', 'toggle'), detail = page.ref('a', 'detail');
  const inside = fakeEl('button'), outside = fakeEl('button');
  detail.contains = el => el === inside;
  const moved = [];
  toggle.focus = () => { moved.push('toggle'); page.document.activeElement = toggle; };
  page.document.activeElement = outside;
  page.click('a', 'toggle', page.target('button'));
  assert.deepEqual(moved, [], 'opening moves no focus');
  assert.equal(page.document.activeElement, outside);
  page.document.activeElement = inside;
  page.click('a', 'toggle', page.target('button'));
  assert.deepEqual(moved, ['toggle'], 'closing with the focus inside');
  assert.equal(page.document.activeElement, toggle);
  // Closing with the focus elsewhere leaves it there.
  page.click('a', 'toggle', page.target('button'));
  page.document.activeElement = outside;
  page.click('a', 'toggle', page.target('button'));
  assert.deepEqual(moved, ['toggle']);
  assert.equal(page.document.activeElement, outside);
});

test('a click on a column header reorders the rows inside each group, and a poll does not until something is clicked or a channel joins or leaves', () => {
  const page = rowsPage();
  page.poll(rowsData());
  const { buttons } = page;
  const press = i => page.header.dispatch('click', { target: { closest: sel => (sel.includes('data-sort') ? buttons[i] : null) } });
  const heads = () => page.order();
  assert.deepEqual(heads(), ['[healthy]', 'a', 'b', 'c', 'v', '[stopped]', 'z'], 'by id to start with');
  assert.deepEqual(buttons.map(b => b.attrs['aria-sort']), ['none', 'none', 'none', 'none']);

  press(1);
  assert.deepEqual(heads(), ['[healthy]', 'a', 'c', 'b', 'v', '[stopped]', 'z'], 'rate, ascending: a figure first, then the rest');
  assert.deepEqual(buttons.map(b => b.attrs['aria-sort']), ['none', 'ascending', 'none', 'none']);
  assert.equal(buttons.dirs.rate.textContent, ' ↑');
  press(1);
  assert.deepEqual(heads(), ['[healthy]', 'b', 'c', 'a', 'v', '[stopped]', 'z'], 'descending');
  assert.equal(buttons[1].attrs['aria-sort'], 'descending');
  assert.equal(buttons.dirs.rate.textContent, ' ↓');

  // The rates change: the rows do not jump.
  page.poll(rowsData({ a: 50, b: 1, c: 2 }));
  assert.deepEqual(heads(), ['[healthy]', 'b', 'c', 'a', 'v', '[stopped]', 'z'], 'a poll leaves the order');
  // A click works it out again, from the figures now.
  press(0);
  assert.deepEqual(heads(), ['[healthy]', 'a', 'b', 'c', 'v', '[stopped]', 'z'], 'by name');
  press(1);
  assert.deepEqual(heads(), ['[healthy]', 'b', 'c', 'a', 'v', '[stopped]', 'z'], 'by rate again, from the figures now (before: a, c, b)');
  assert.deepEqual(buttons.map(b => b.attrs['aria-sort']), ['none', 'ascending', 'none', 'none']);

  // A channel joins: the order is worked out again.
  const more = rowsData({ a: 50, b: 1, c: 2 });
  more.d = liveCh('Delta', 0.5);
  page.poll(more);
  assert.deepEqual(heads(), ['[healthy]', 'd', 'b', 'c', 'a', 'v', '[stopped]', 'z']);
  // A channel changes group: likewise.
  more.b.status.progress.source_error = { stage: 'manifest', message: 'm' };
  page.poll(more);
  assert.deepEqual(heads(), ['[attention]', 'b', '[healthy]', 'd', 'c', 'a', 'v', '[stopped]', 'z']);

  // The third click is the default order again, worked out from the ids, not
  // from the order the rows are in.
  const rates = { a: 50, b: 1, c: 99 };
  const again = rowsData(rates);
  again.d = liveCh('Delta', 0.5);
  again.b.status.progress.source_error = { stage: 'manifest', message: 'm' };
  page.poll(again);
  press(1);
  assert.deepEqual(heads(), ['[attention]', 'b', '[healthy]', 'c', 'a', 'd', 'v', '[stopped]', 'z'], 'descending, with c ahead now');
  press(1);
  assert.deepEqual(buttons.map(b => b.attrs['aria-sort']), ['none', 'none', 'none', 'none']);
  assert.deepEqual(heads(), ['[attention]', 'b', '[healthy]', 'a', 'c', 'd', 'v', '[stopped]', 'z']);
  assert.equal(buttons.dirs.rate.textContent, '');
});

test('the column header shows while there are rows, and hides when the list is empty or the filter leaves none', () => {
  const page = rowsPage();
  assert.equal(page.header.hidden, true, 'hidden to start with, as index.html has it');
  assert.match(pageHTML(), /id="channelCols" hidden>/);
  page.poll(rowsData());
  assert.equal(page.header.hidden, false);
  page.search('zzz');
  assert.equal(page.header.hidden, true, 'nothing matches');
  page.search('');
  assert.equal(page.header.hidden, false);
  page.poll({});
  assert.equal(page.header.hidden, true, 'no channels');
  page.poll(rowsData());
  assert.equal(page.header.hidden, false);
});

// items.js alone, with the real templates and a column header: what the list
// shows, one string per child, a hidden one marked.
function filteredList({ timers = syncTimers } = {}) {
  const tpls = itemTemplates(pageHTML());
  const list = fakeList(), header = fakeEl();
  header.hidden = true;
  header.querySelectorAll = () => [];
  const items = domHarness('items.js', { document: { activeElement: null, getElementById: id => tpls[id], createElement: fakeEl }, imports: itemsImports, ...timers });
  items.initColumns(header);
  const shows = () => list.children.map(c => {
    const hidden = c.hidden ? ' hidden' : '';
    if (c.dataset.channelId) return c.dataset.channelId + hidden;
    if (c.tag === 'h2') return `[${c.dataset.group} ${c.children.at(-1).textContent}]${hidden}`;
    return `(${c.className})`;
  });
  const draw = data => items.renderItems(list, plain(data), []);
  return { items, list, header, shows, draw };
}

const filterData = () => ({
  bad: { config: { title: 'Bravo' }, status: { running: true, mode: 'live', progress: { source_error: { stage: 'manifest', message: 'm' } } } },
  get: { config: { title: 'Golf' }, status: { running: true, mode: 'static_ingesting' } },
  one: { config: { title: 'Alpha', source_url: 'https://host/one.mpd' }, status: { running: true, mode: 'live' } },
  rec: { config: { title: 'Alto' }, status: { running: true, mode: 'vod' } },
  off: { config: { title: 'Delta' }, status: { running: false, stopped: true } },
});

test('the list shows what passes the chip and the search, counts it under each heading, and hides a heading and the column header with nothing to show', () => {
  const { items, header, shows, draw } = filteredList();
  items.filterBy({ chip: 'all' });
  assert.deepEqual([shows(), header.hidden], [[], true], 'nothing to filter before the first render');
  draw(filterData());
  const all = ['[attention 1]', 'bad', '[healthy 3]', 'get', 'one', 'rec', '[stopped 1]', 'off'];
  assert.deepEqual([shows(), header.hidden], [all, false]);
  const by = (part, want, what) => {
    items.filterBy(part);
    assert.deepEqual(shows(), want, what);
    assert.equal(header.hidden, false, what);
  };
  by({ chip: 'degraded' }, ['[attention 1]', 'bad', '[healthy 0] hidden', 'get hidden', 'one hidden', 'rec hidden', '[stopped 0] hidden', 'off hidden'], 'degraded');
  by({ chip: 'live' }, ['[attention 1]', 'bad', '[healthy 1]', 'get hidden', 'one', 'rec hidden', '[stopped 0] hidden', 'off hidden'], 'live');
  by({ chip: 'ingesting' }, ['[attention 0] hidden', 'bad hidden', '[healthy 1]', 'get', 'one hidden', 'rec hidden', '[stopped 0] hidden', 'off hidden'], 'ingesting');
  by({ chip: 'vod' }, ['[attention 0] hidden', 'bad hidden', '[healthy 1]', 'get hidden', 'one hidden', 'rec', '[stopped 0] hidden', 'off hidden'], 'vod');
  by({ chip: 'stopped' }, ['[attention 0] hidden', 'bad hidden', '[healthy 0] hidden', 'get hidden', 'one hidden', 'rec hidden', '[stopped 1]', 'off'], 'stopped');
  by({ chip: 'all' }, all, 'all');

  // Each part of the filter is kept while the other changes.
  by({ chip: 'live' }, ['[attention 1]', 'bad', '[healthy 1]', 'get hidden', 'one', 'rec hidden', '[stopped 0] hidden', 'off hidden'], 'live');
  const liveAl = ['[attention 0] hidden', 'bad hidden', '[healthy 1]', 'get hidden', 'one', 'rec hidden', '[stopped 0] hidden', 'off hidden'];
  by({ query: 'al' }, liveAl, 'the chip stays when the search changes');
  by({ chip: 'all' }, ['[attention 0] hidden', 'bad hidden', '[healthy 2]', 'get hidden', 'one', 'rec', '[stopped 0] hidden', 'off hidden'], 'the search stays when the chip changes');
  by({ chip: 'live' }, liveAl, 'and back');

  // A sort places the rows again, filtered as before.
  items.sortBy('name');
  items.sortBy('name');
  assert.deepEqual(shows(), ['[attention 0] hidden', 'bad hidden', '[healthy 1]', 'get hidden', 'rec hidden', 'one', '[stopped 0] hidden', 'off hidden'], 'by name, descending');
});

test('the list says no match when channels are there and none shows, and no channels without it', () => {
  const { items, list, header, shows, draw } = filteredList();
  const notes = () => list.children.filter(c => String(c.className).startsWith('empty'));
  items.filterBy({ query: 'zzz' });
  draw({});
  assert.deepEqual([shows(), header.hidden], [['(empty state)'], true], 'no channels: the filter adds no note');

  draw(filterData());
  assert.equal(header.hidden, true);
  assert.equal(shows().at(-1), '(empty filtered)', 'no match, behind the channels');
  assert.deepEqual(notes().map(n => n.textContent), [zhWords.noMatch]);
  const note = notes()[0];
  items.filterBy({ chip: 'live' });
  assert.equal(notes()[0], note, 'still no match: the same note');
  draw(filterData());
  items.sortBy('name');
  assert.equal(notes().length, 1, 'a poll and a sort leave one note');
  assert.equal(shows().at(-1), '(empty filtered)');

  items.filterBy({ query: 'alpha' });
  assert.deepEqual([notes(), header.hidden], [[], false], 'a match takes the note away');
  items.filterBy({ query: 'zzz' });
  assert.equal(notes().length, 1);
  draw({});
  assert.deepEqual(shows(), ['(empty state)'], 'the last channel gone takes it too');
});

test('a channel that arrives, or changes, while a chip is active is filtered by the render itself', () => {
  const { items, list, header, shows, draw } = filteredList();
  items.filterBy({ chip: 'vod' });
  const data = filterData();
  draw(data);
  assert.deepEqual(shows(), ['[attention 0] hidden', 'bad hidden', '[healthy 1]', 'get hidden', 'one hidden', 'rec', '[stopped 0] hidden', 'off hidden']);
  data.new = { config: { title: 'New' }, status: { running: true, mode: 'live' } };
  draw(data);
  assert.equal(list.children.find(c => c.dataset.channelId === 'new').hidden, true);
  data.new.status.mode = 'vod';
  draw(data);
  assert.equal(list.children.find(c => c.dataset.channelId === 'new').hidden, false);
  assert.ok(shows().includes('[healthy 2]'), 'and counted');
  draw({ one: data.one });
  assert.deepEqual([shows().at(-1), header.hidden], ['(empty filtered)', true]);
});

test('a chip click paints the pressed chip and filters by it, and the search box filters by its text trimmed and lower-cased', () => {
  const calls = [], nodes = {};
  const pills = ['all', 'live'].map(filter => Object.assign(fakeEl('button'), { dataset: { filter } }));
  const node = id => (nodes[id] ||= Object.assign(fakeEl(), { querySelectorAll: () => pills, value: '' }));
  const noop = () => {};
  loadMain({ addEventListener: noop, querySelectorAll: () => [], documentElement: {}, getElementById: node }, pageGlobals(), {
    './items.js': { filterBy: part => calls.push(plain(part)) },
  });
  node('filters').dispatch('click', { target: { closest: () => pills[1] } });
  assert.deepEqual(calls, [{ chip: 'live' }]);
  assert.deepEqual(pills.map(b => b.attrs['aria-pressed']), ['false', 'true']);
  node('filters').dispatch('click', { target: { closest: () => null } });
  node('search').value = '  AlPha ';
  node('search').dispatch('input');
  assert.deepEqual(calls.slice(1), [{ query: 'alpha' }], 'a click beside the chips does nothing');
});

test('with no channels the summary, search, filters and header add button are hidden and the empty list has the one 新增頻道; any channel brings them back', () => {
  // Before the first answer, and after a failed one, the page shows everything.
  assert.deepEqual(plain(dashboard.chromeView(null)), { summary: { hidden: false }, toolbar: { hidden: false }, headerAdd: { hidden: false } });
  assert.deepEqual(plain(dashboard.chromeView(1)), plain(dashboard.chromeView(null)));
  assert.deepEqual(plain(dashboard.chromeView(0)), { summary: { hidden: true }, toolbar: { hidden: true }, headerAdd: { hidden: true } });
  const html = pageHTML();
  for (const tag of ['<ul class="summary" id="summary"', '<div class="toolbar" id="toolbar"', '<button class="btn btn-primary btn-lg" id="openAdd"']) {
    assert.ok(html.includes(tag), tag);
  }
  assert.doesNotMatch(html, /id="(summary|toolbar|openAdd)"[^>]* hidden/, 'nothing starts hidden: a gateway with channels never flashes the empty page');
  // The search box and the pills are both in the toolbar.
  const toolbar = html.match(/<div class="toolbar" id="toolbar">([\s\S]*?)\n    <\/div>\n\n    <div class="channels">/)[1];
  assert.match(toolbar, /id="search"/);
  assert.match(toolbar, /id="filters"/);

  const page = rowsPage();
  const shown = () => ['summary', 'toolbar', 'openAdd'].map(id => !page.node(id).hidden);
  assert.deepEqual(shown(), [true, true, true]);
  page.poll(rowsData());
  assert.deepEqual(shown(), [true, true, true]);
  page.search('zzz');
  assert.deepEqual(shown(), [true, true, true], 'a filter that matches nothing is not an empty list');
  page.search('');
  page.poll({});
  assert.deepEqual(shown(), [false, false, false], 'the gateway answered with no channels');
  const adds = page.list.children.flatMap(c => c.children).filter(c => c.dataset && c.dataset.openAdd !== undefined);
  assert.deepEqual(adds.map(b => b.textContent), ['新增頻道'], 'the empty list has the one add button');
  page.poll({ a: liveCh('Alpha', 1) });
  assert.deepEqual(shown(), [true, true, true], 'the first channel brings the page back');
  page.poll({});
  assert.deepEqual(shown(), [false, false, false], 'and an emptied list takes it away again');
});

test('the page gives the row its words: a toggle, a column header of buttons, and a note that closes with the row', () => {
  const html = pageHTML();
  const tpl = templateHTML(html, 'channelItemTpl');
  assert.match(tpl, /<button type="button" class="r-toggle" data-f="toggle" aria-expanded="false">/);
  assert.match(tpl, /<div class="ch-detail" data-f="detail" hidden>/, 'a closed detail is hidden');
  // Each figure cell names itself for a screen reader, the header having the visible names.
  for (const name of ['擷取速率', '頻寬', '已存', '已執行']) assert.match(tpl, new RegExp(`<span class="vh">${name} </span>`), name);
  const cols = html.match(/<div class="ch-cols"[\s\S]*?<\/div>/)[0];
  assert.deepEqual([...cols.matchAll(/data-sort="(\w+)" aria-sort="none"><span>([^<]+)<\/span></g)].map(m => [m[1], m[2]]),
    [['name', '頻道'], ['rate', '擷取速率'], ['bw', '頻寬'], ['stored', '已存']]);
  // The stylesheet: the sentence goes while the row is open, the chevron turns, and the turn is not forced on those who ask for less motion.
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8');
  assert.match(css, /\.ch-item\.open \.r-note \{ display: none; \}/);
  assert.match(css, /\.ch-item\.open \.r-chev \{ transform: rotate\(180deg\); \}/);
  assert.match(css.slice(css.indexOf('prefers-reduced-motion')), /\.r-chev \{ transition: none; \}/);
});

// ── Motion: busy buttons, entrances and the fade of a leaving row ───────────

// Timers a test fires by hand: what items.js waits on after an animation.
function manualTimers() {
  const pending = new Map();
  let next = 0;
  return {
    setTimeout(fn, ms) { pending.set(++next, { fn, ms }); return next; },
    clearTimeout(id) { pending.delete(id); },
    pending,
    fire() { [...pending.values()].forEach(t => t.fn()); pending.clear(); },
  };
}

// A running channel, with what the buttons under test need.
const busyData = (rates = {}) => ({
  a: liveCh('Alpha', rates.a ?? 1, { actions: ['restart', 'stop', 'transition_to_vod', 'restore_to_live'] }),
  b: liveCh('Bravo', rates.b ?? 3, { actions: ['restart', 'stop', 'transition_to_vod', 'restore_to_live'] }),
});

test('a button of an action in flight is disabled and marked from the answer to the dialog until the request settles, through polls, and no other channel is touched', async () => {
  const replies = [];
  const send = async () => { const d = deferred(); replies.push(d); await d.promise; };
  const answer = deferred();
  const h = rowsPage({
    api: { restartChannel: send, stopChannel: send, transitionToVOD: send, restoreToLive: send },
    confirm: () => answer.promise,
  });
  h.poll(busyData());
  const press = (id, action) => {
    const btn = { dataset: { action }, closest: () => ({ dataset: { channelId: id } }) };
    h.list.dispatch('click', { target: { closest: () => btn } });
  };
  const state = (id, name) => { const b = h.ref(id, name); return [b.attrs.disabled ?? null, b.attrs['aria-busy'] ?? null]; };
  const idle = [null, null], busy = ['', 'true'];
  const settle = () => new Promise(r => setImmediate(r));

  press('a', 'stop');
  await settle();
  assert.deepEqual(state('a', 'stopBtn'), idle, 'while the dialog is open nothing is busy');
  answer.resolve(true);
  await settle();
  assert.deepEqual(state('a', 'stopBtn'), busy, 'once agreed it is');
  assert.deepEqual(state('b', 'stopBtn'), idle, 'another channel keeps its button');
  assert.deepEqual(state('a', 'menuRestart'), idle, 'and so does another action of the same channel');
  press('a', 'stop');
  await settle();
  assert.equal(replies.length, 1, 'a second press sends nothing');

  h.poll(busyData({ a: 7 }));
  assert.deepEqual(state('a', 'stopBtn'), busy, 'a poll that draws the row again leaves it busy');
  assert.deepEqual(state('b', 'stopBtn'), idle, 'and draws the other row as it was');
  h.poll(busyData({ a: 8 }));
  assert.deepEqual(state('a', 'stopBtn'), busy);

  replies[0].resolve();
  await settle();
  assert.deepEqual(state('a', 'stopBtn'), idle, 'restored after success');
  assert.equal(h.refreshes(), 1);

  // The menu's restart, and a failure.
  press('a', 'restart');
  await settle();
  assert.deepEqual(state('a', 'menuRestart'), busy);
  assert.deepEqual(state('a', 'stopBtn'), idle);
  replies[1].reject(new Error('boom'));
  await settle();
  assert.deepEqual(state('a', 'menuRestart'), idle, 'restored after a failure too');
  assert.equal(h.said.at(-1)[1], 'err');
  assert.equal(h.refreshes(), 1, 'a failure does not refresh the list');
});

test('the remedy on a row is the button that turns busy, and the view model says so for exactly the actions in flight', () => {
  const stopped = { running: false, stopped: true, actions: ['restart'] };
  const refs = busy => itemView('c', {}, stopped, undefined, busy);
  assert.deepEqual(plain(refs([]).refs.primaryBtn.attrs), { 'data-action': 'restart', disabled: null, 'aria-busy': null });
  assert.deepEqual(plain(refs(['restart']).refs.primaryBtn.attrs), { 'data-action': 'restart', disabled: '', 'aria-busy': 'true' });
  assert.deepEqual(plain(refs(['stop']).refs.primaryBtn.attrs), { 'data-action': 'restart', disabled: null, 'aria-busy': null }, 'another action in flight');
  const live = { running: true, mode: 'live', actions: ['restart', 'stop', 'transition_to_vod', 'restore_to_live'] };
  const v = busy => itemView('c', {}, live, undefined, busy).refs;
  assert.deepEqual(['stopBtn', 'menuRestart', 'menuVod', 'menuRestore'].map(n => v(['vod', 'restore-live'])[n].attrs.disabled),
    [null, null, '', ''], 'each button of an action, no other');
  const failed = itemView('c', {}, { running: true, mode: 'vod_failed', actions: ['restart', 'transition_to_vod'] }, undefined, ['vod']).refs;
  assert.deepEqual([failed.primaryBtn.text, failed.primaryBtn.attrs.disabled], ['重試', ''], 'a retry is a vod action');
});

test('an action on a channel is sent once while it is in flight, and says when it starts and ends', async () => {
  const log = [];
  const d = deferred();
  const actions = channelActions.channelActions({
    api: { stopChannel: async id => { log.push(['send', id]); await d.promise; } },
    confirm: async () => { log.push(['ask']); return true; },
    notify: (...a) => log.push(['notify', a[0]]), changed: () => log.push(['changed']),
    channel: () => infoOf(LIVE), cleanup: () => 'on_expire',
    setBusy: (id, action, on) => log.push(['busy', id, action, on]),
  });
  const first = actions.stop('c1');
  await new Promise(r => setImmediate(r));
  await actions.stop('c1');
  assert.deepEqual(log, [['ask'], ['busy', 'c1', 'stop', true], ['send', 'c1']], 'the second press is ignored, and asks nothing');
  d.resolve();
  await first;
  assert.deepEqual(log.slice(3), [['notify', '已停止'], ['changed'], ['busy', 'c1', 'stop', false]]);
  log.length = 0;
  const declined = channelActions.channelActions({
    api: {}, confirm: async () => false, notify: () => {}, changed: () => {}, channel: () => infoOf(LIVE), cleanup: () => '',
    setBusy: (...a) => log.push(a),
  });
  await declined.stop('c1');
  assert.deepEqual(log, [], 'a declined dialog is never busy');
});

test('a row of a removed channel fades out where it stood and leaves after its animation, or its timer; the same id coming back gets a working row', () => {
  const timers = manualTimers();
  const page = rowsPage({ timers });
  page.poll(busyData());
  const [rowA, rowB] = ['a', 'b'].map(id => page.root(id));
  const withId = id => page.list.children.filter(c => c.dataset.channelId === id);

  page.poll({ b: busyData().b });
  assert.equal(page.items.channelFor('a'), null, 'the page forgets it at once');
  assert.deepEqual(withId('a'), [rowA], 'its row is still in the list');
  assert.equal(rowA.classList.contains('leaving'), true);
  assert.deepEqual(page.order().filter(x => x === 'a' || x === 'b'), ['a', 'b'], 'where it stood, not at the end');
  const before = page.list.children.length;
  rowA.dispatch('animationend', { target: fakeEl() });
  assert.equal(page.list.children.length, before, 'an animation of something inside it does not end the fade');
  rowA.dispatch('animationend', { target: rowA });
  assert.deepEqual(withId('a'), [], 'it leaves when the fade ends');
  assert.equal(page.root('b'), rowB, 'the others are kept');

  // The timer is the end when no animation event comes: reduced motion, a tab nobody draws.
  page.poll({});
  page.poll(busyData());
  page.poll({ b: busyData().b });
  assert.equal(withId('a')[0].classList.contains('leaving'), true);
  timers.fire();
  assert.deepEqual(withId('a'), [], 'it leaves when its timer fires');

  // Back with the same id while the old row fades.
  page.poll(busyData());
  page.poll({ b: busyData().b });
  const old = withId('a')[0];
  page.poll(busyData());
  assert.equal(withId('a').length, 2);
  const fresh = withId('a').find(r => r !== old);
  assert.equal(fresh.classList.contains('leaving'), false, 'the new row is not leaving');
  const toggle = fresh.querySelectorAll().find(r => r.dataset.f === 'toggle');
  toggle.dispatch('click', { target: page.target('button') });
  assert.equal(page.items.isOpen('a'), true, 'it opens');
  assert.equal(fresh.classList.contains('open'), true);
  assert.equal(old.classList.contains('open'), false, 'and the old row is not the one that answers');
  old.dispatch('animationend', { target: old });
  assert.deepEqual(withId('a'), [fresh], 'the old row goes, the new one stays');
  assert.notEqual(page.items.channelFor('a'), null);
});

test('a leaving row is not a channel to the filter, its count or the empty notice', () => {
  const timers = manualTimers();
  const page = rowsPage({ timers });
  page.poll(busyData());
  page.poll({ a: busyData().a });
  const leaver = page.list.children.find(c => c.dataset.channelId === 'b');
  assert.equal(leaver.classList.contains('leaving'), true);
  page.search('zzz');
  assert.equal(leaver.hidden, false, 'the filter does not hide a row that is going anyway');
  assert.equal(page.root('a').hidden, true);
  assert.ok(page.list.children.find(c => c.className === 'empty filtered'), 'and it does not stop the no-match notice');
  page.search('');
  const head = page.list.children.find(c => c.dataset.group === 'healthy' && c.tag === 'h2');
  assert.equal(head.children.at(-1).textContent, '1', 'nor is it counted under its heading');
});

test('a row made after the first render, and a detail the operator opens, get a transient class that goes with their animation, and a poll, a filter or a sort never gives it again', () => {
  const timers = manualTimers();
  const page = rowsPage({ timers });
  const classes = () => page.list.children.filter(c => c.dataset.channelId).map(c => [c.dataset.channelId, ['entering', 'leaving'].filter(k => c.classList.contains(k)).join('')]);
  page.poll(busyData());
  assert.equal(page.list.classList.contains('list-enter'), true, 'the first render fades the list in once');
  assert.deepEqual(classes(), [['a', ''], ['b', '']], 'and the rows, being part of it, have no entrance of their own');
  timers.fire();
  assert.equal(page.list.classList.contains('list-enter'), false, 'taken off when it is over');
  page.poll(busyData({ a: 4 }));
  assert.equal(page.list.classList.contains('list-enter'), false, 'a poll does not bring it back');

  page.poll({ ...busyData(), n: liveCh('New', 1) });
  assert.deepEqual(classes().filter(([, k]) => k), [['n', 'entering']], 'a channel that joins comes in by itself');
  const added = page.root('n');
  added.dispatch('animationend', { target: added });
  assert.equal(added.classList.contains('entering'), false, 'its animation ends it');
  page.poll({ ...busyData(), n: liveCh('New', 2) });
  assert.deepEqual(classes().filter(([, k]) => k), [], 'a poll does not give it again');

  // The detail: only the operator's opening, never a poll, a filter or a re-sort.
  const detail = id => page.ref(id, 'detail');
  assert.equal(detail('a').classList.contains('opening'), false);
  page.click('a', 'toggle', page.target('button'));
  assert.equal(detail('a').classList.contains('opening'), true, 'opening dresses the detail');
  assert.equal(detail('b').classList.contains('opening'), false);
  detail('a').dispatch('animationend', { target: detail('a') });
  assert.equal(detail('a').classList.contains('opening'), false);
  page.poll({ ...busyData({ a: 5 }), n: liveCh('New', 2) });
  page.chip('stopped');
  page.chip('all');
  page.search('zzz');
  page.search('');
  page.header.dispatch('click', { target: { closest: () => ({ dataset: { sort: 'rate' } }) } });
  assert.equal(page.isOpen('a').state, true, 'still open');
  assert.equal(detail('a').classList.contains('opening'), false, 'a filter, a poll and a sort do not open it again');
  assert.deepEqual(classes().filter(([, k]) => k), []);
  page.click('a', 'toggle', page.target('button'));
  assert.equal(detail('a').classList.contains('opening'), false, 'closing is not dressed');
  page.click('a', 'toggle', page.target('button'));
  assert.equal(detail('a').classList.contains('opening'), true);
  timers.fire();
  assert.equal(detail('a').classList.contains('opening'), false, 'and its timer takes the class off when no animation event comes');
});

test('the toast keeps its words while it fades out and loses them after, and a new message in between keeps its own', () => {
  const h = toastDom();
  h.ctx.showMsg('已重啟', 'ok');
  h.ctx.clearMsg();
  assert.equal(h.el('msg').hidden, true, 'hidden at once');
  assert.equal(h.el('msgText').textContent, '已重啟', 'but not empty while it fades');
  const wipe = [...h.timers.values()].find(t => t.delay === 400);
  assert.ok(wipe, 'a timer takes the words off');
  wipe.fn();
  assert.equal(h.el('msgText').textContent, '');
  h.ctx.showMsg('一', 'err');
  h.ctx.clearMsg();
  h.ctx.showMsg('二', 'err');
  [...h.timers.values()].forEach(t => t.fn());
  assert.equal(h.el('msgText').textContent, '二', 'a message that came in meanwhile is not wiped');
  assert.equal(h.el('msg').hidden, false);
  h.ctx.clearMsgIf('二');
  h.ctx.clearMsgIf('二');
  assert.equal(h.el('msg').hidden, true);
});

test('a form that is submitting says so on itself, and the stylesheet draws the spinner on the submit button of a busy form', () => {
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /form\[aria-busy="true"\] \.btn\[type="submit"\]/);
  const html = pageHTML();
  assert.match(html, /<p class="empty"><span class="spin" aria-hidden="true"><\/span><span>載入中…<\/span><\/p>/);
  assert.match(html, /id="exportLoading"><span class="spin" aria-hidden="true"><\/span><span>檢查中…<\/span><\/p>/);
});

test('the stylesheet fades overlays and the toast both ways with transitions, takes no clicks while they leave, and switches every motion off for reduced motion', () => {
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const at = css.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(at > 0);
  const rulesOf = text => [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => [sel.replace(/\s+/g, ' ').trim(), body]);
  const topLevel = sel => { // split at commas outside brackets
    const out = []; let depth = 0, cur = '';
    for (const ch of sel) {
      if ('([' .includes(ch)) depth++;
      if (')]'.includes(ch)) depth--;
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    return [...out, cur.trim()].filter(Boolean);
  };
  const reduced = rulesOf(css.slice(at));
  const stilled = new Set(reduced.filter(([, body]) => /(animation|transition): none|display: none/.test(body)).flatMap(([sel]) => topLevel(sel)));
  const moving = rulesOf(css.slice(0, at)).filter(([, body]) => /(^|[;\s])(animation|transition):/.test(body)).flatMap(([sel]) => topLevel(sel));
  assert.ok(moving.length >= 20, 'there is motion to switch off');
  for (const sel of moving) assert.ok(stilled.has(sel), `${sel} moves and reduced motion does not stop it`);
  // Nothing is left invisible by it: the reduced rules set no opacity, visibility or transform.
  for (const [sel, body] of reduced) assert.doesNotMatch(body, /opacity|visibility|transform/, sel);

  const rules = rulesOf(css.slice(0, at));
  const body = sel => rules.filter(([s]) => topLevel(s).includes(sel)).map(([, b]) => b).join(';');
  for (const sel of ['.drawer-overlay', '.toast', '.drawer']) assert.match(body(sel), /transition:[^;]*opacity/, sel);
  for (const sel of ['.drawer-overlay', '.toast']) assert.match(body(sel), /display var\(--dur-base\) allow-discrete/, `${sel} waits for the fade before it goes`);
  assert.match(body('.drawer-overlay'), /pointer-events: none/, 'a closed overlay takes no clicks while it fades');
  assert.match(body('.drawer-overlay.open'), /pointer-events: auto/);
  assert.match(body('.toast[hidden]'), /pointer-events: none/);
  assert.doesNotMatch(css, /@keyframes (slide-in|pop-in)/, 'one mechanism, in and out');
  // The entrances that hang on a class are never on a base selector.
  for (const sel of ['.ch-item', '.ch-detail', '#channelList', '.ch-row', '.note']) assert.doesNotMatch(body(sel), /animation:/, sel);
  // Only what is going on moves for ever: the spinner, the bar without a value, the dot of a lost gateway.
  const forever = rules.filter(([, b]) => /animation:[^;]*infinite/.test(b)).flatMap(([s]) => topLevel(s)).sort();
  assert.deepEqual(forever, [
    '.gw-status[data-state="err"] .gw-dot',
    '.spin',
    ':is(.btn[aria-busy="true"], form[aria-busy="true"] .btn[type="submit"])::after',
    'progress.prog-bar:indeterminate',
  ].sort());
});

// ── Interface languages ─────────────────────────────────────────────────────
// The admin page's words are one catalogue (js/i18n/zh-Hant.mjs), looked up
// through t() from js/i18n.mjs when they are used. The tests above run in
// zh-Hant, the default, and assert its words as they always were. These tests
// hold the catalogues to their shape: no Chinese or Japanese outside them, a
// text for every key the markup or the code names, no key nobody uses, and
// each sentence that takes values said whole, in each of the three languages.
// The rules of the lookup and of the choice of language: shared_test.cjs.
const CJK = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
const ADMIN_DIR = `${__dirname}/static/admin`;
const CATALOGUE_FILE = `${ADMIN_DIR}/js/i18n/zh-Hant.mjs`;
const CATALOGUE_FILES = ['zh-Hant', 'en', 'ja'].map(code => `${ADMIN_DIR}/js/i18n/${code}.mjs`);
// The interface language is a module-level setting: a test that changes it, and one
// that fails half way, must not leave the next in English.
afterEach(() => i18nNs.setLanguage('zh-Hant'));
const adminScripts = () => {
  const found = [];
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(path); else if (/\.(js|mjs)$/.test(e.name)) found.push(path);
  });
  walk(`${ADMIN_DIR}/js`);
  return found;
};
const codeScripts = () => adminScripts().filter(f => !CATALOGUE_FILES.includes(f));
const rawIndexHTML = () => fs.readFileSync(`${ADMIN_DIR}/index.html`, 'utf8');
// The keys the markup names: data-t="key" for text, data-t-<attribute>="key" for an attribute.
const markupKeys = () => [...rawIndexHTML().matchAll(/\bdata-t(?:-[\w-]+)?="([^"]+)"/g)].map(m => m[1]);
// The keys the code names outright: t('key' or inEveryLanguage('key'.
const codeKeys = () => codeScripts().flatMap(f => [...fs.readFileSync(f, 'utf8').matchAll(/\b(?:t|inEveryLanguage)\(\s*'([^']+)'/g)].map(m => m[1]));
// Keys the code builds from a code the server or the page names: `<table>:<code>`.
// Each table has one lookup, found in the code by the pattern given here.
const TABLE_LOOKUPS = {
  mode: /codeText\('mode'/, media: /codeText\('media'/, reason: /codeText\('reason'/, failure: /codeText\('failure'/,
  exportState: /codeText\('exportState'/, error: /codeText\('error'/, field: /codeText\('field'/, keyModeDesc: /codeText\('keyModeDesc'/,
  decrypt: /codeText\('decrypt'/, sourceError: /codeText\('sourceError'/, segStage: /codeText\('segStage'/, origin: /codeText\('origin'/,
  hold: /codeText\('hold'/, group: /t\(`group:\$\{key\}`\)/,
};

test('no Chinese or Japanese is left in the markup, the stylesheet or the code outside the zh-Hant and ja catalogues', () => {
  const files = adminScripts();
  assert.ok(files.length > 15 && files.includes(CATALOGUE_FILE), 'the admin scripts were found');
  assert.equal(files.filter(f => CATALOGUE_FILES.includes(f)).length, 3, 'and the three catalogues');
  const own = CATALOGUE_FILES.filter(f => !f.endsWith('/en.mjs'));
  const left = [...files.filter(f => !own.includes(f)), `${ADMIN_DIR}/index.html`, `${ADMIN_DIR}/admin.css`].filter(f => CJK.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(left, []);
  for (const f of own) assert.ok(CJK.test(fs.readFileSync(f, 'utf8')), `${f} is where its words are`);
});

test('every key the markup or the code names has a text', () => {
  const keys = markupKeys();
  assert.ok(keys.length > 100, 'the markup names its keys');
  for (const key of [...keys, ...codeKeys()]) assert.ok(Object.hasOwn(zhWords, key), `no text for ${key}`);
  // The templates are read by the same rule: the keys inside a <template> are among those above, and
  // main.js fills each template's content (the test after this one).
  const templates = [...rawIndexHTML().matchAll(/<template id="[^"]+">([\s\S]*?)<\/template>/g)].map(m => m[1]);
  assert.ok(templates.length >= 5 && templates.some(tpl => /\bdata-t(?:-[\w-]+)?="/.test(tpl)), 'the templates carry keys');
  assert.deepEqual([...i18nNs.LANGUAGES], ['zh-Hant', 'en', 'ja']);
});

test('main.js writes the words into the page and into every template at start-up, and sets the language of the page', () => {
  const { documentElement, document, filled } = bootMain(pageGlobals());
  assert.deepEqual(filled, [zhWords.cancel], 'the template content was filled once, in the default language');
  assert.equal(documentElement.lang, 'zh-Hant');
  assert.equal(document.title, zhWords.pageTitle);
});

test('every catalogue key is used: named by the markup or the code, or looked up by a table whose one lookup is in the code', () => {
  const sources = codeScripts().map(f => fs.readFileSync(f, 'utf8')).join('\n');
  const named = new Set([...markupKeys(), ...codeKeys()]);
  for (const [table, lookup] of Object.entries(TABLE_LOOKUPS)) assert.match(sources, lookup, `${table}: the code has no lookup of it`);
  const dead = Object.keys(zhWords).filter(key => !named.has(key) && !TABLE_LOOKUPS[key.slice(0, key.indexOf(':'))]);
  assert.deepEqual(dead, [], 'keys nothing uses');
  for (const key of Object.keys(zhWords)) assert.ok(['string', 'function'].includes(typeof zhWords[key]), `${key} is a string or a function`);
  // The tables that follow the server's codes hold only codes the server has, written as it writes them.
  const codes = table => Object.keys(zhWords).filter(k => k.startsWith(`${table}:`)).map(k => k.slice(table.length + 1));
  const serverErrors = new Set(names.errors.map(errorKey));
  const exportCodes = new Set([...names.export_reason_codes, ...names.export_failure_codes]);
  for (const code of codes('error')) assert.ok(serverErrors.has(code) || code === 'unauthorized' || !code.includes('/') , `error:${code} is not a code the Go side defines`);
  for (const table of ['reason', 'failure']) for (const code of codes(table)) assert.ok(exportCodes.has(code), `${table}:${code} is not an Export code of the Go side`);
  assert.deepEqual(codes('exportState').sort(), [...names.export_states].sort());
  for (const mode of names.modes) assert.ok(codes('mode').includes(mode), `mode:${mode}`);
});

// Each sentence of the catalogue that takes values, called with real values, and what it says whole: the
// strings the page produced before its words moved into the catalogue.
const SENTENCES = {
  diskFreeLabelOf: [[['500 GiB'], '磁碟剩餘（共 500 GiB）']],
  leftoverBoth: [[['1.0 KiB', '2.0 KiB'], '資料 1.0 KiB · Export 2.0 KiB']],
  leftoverExport: [[['2.0 KiB'], 'Export 2.0 KiB']],
  lowSpaceWarn: [[['12 GiB', '20 GiB'], '磁碟空間偏低：剩餘 12 GiB，低於警告門檻 20 GiB'], [['', '20 GiB'], '磁碟空間偏低：低於警告門檻 20 GiB']],
  lowSpaceHeld: [
    [['1.0 GiB', '5.0 GiB'], '磁碟空間不足（剩餘 1.0 GiB），所有頻道已暫停擷取。已存內容仍可播放，不會刪除任何資料。剩餘空間回到 5.0 GiB 後自動恢復。'],
    [['', '5.0 GiB'], '磁碟空間不足，所有頻道已暫停擷取。已存內容仍可播放，不會刪除任何資料。剩餘空間回到 5.0 GiB 後自動恢復。'],
  ],
  playlistsEnded: [[['1', '3'], '已結束 1/3 個播放清單']],
  ingestHeld: [[['磁碟空間不足', '12-22 15:25'], '擷取暫停：磁碟空間不足（自 12-22 15:25 起）'], [['', ''], '擷取暫停']],
  startFailed: [[['12-22 15:25'], '上次啟動失敗（12-22 15:25）'], [[''], '上次啟動失敗']],
  interfaceLanguageIs: [[['繁體中文'], '介面語言：繁體中文']],
  warnCount: [[[3], '3 則警告']],
  quantity: [[['3.2', '段/秒'], '3.2 段/秒'], [['1.3', 'MiB/秒'], '1.3 MiB/秒']],
  unitBytesPerSec: [[['MiB'], 'MiB/秒']],
  unitSegments: [[[75], '段']],
  unitSegmentsPct: [[[42], '段（42%）']],
  unitSegmentsOfTotal: [[['1,200'], '/ 1,200 段']],
  unitSegmentsBytes: [[['3.0 GiB'], '段 · 3.0 GiB']],
  progVodDone: [[['3.0 GiB'], '完成 · 3.0 GiB']],
  progProcessed: [[['3.0 GiB'], '已處理 3.0 GiB']],
  processedSegments: [[['75'], '已處理 75 段']],
  rateWithBytes: [[['3.2 段/秒', '1.3 MiB/秒'], '3.2 段/秒（1.3 MiB/秒）']],
  etaRemaining: [[['5 分'], '剩餘約 5 分']],
  queueDepth: [[['4'], '佇列 4']],
  uptime: [[['2 小時 5 分'], '已執行 2 小時 5 分']],
  segmentsDropped: [[['2'], '已放棄 2 段']],
  segmentsFailed: [[['3'], '失敗 3 次']],
  durSeconds: [[[45], '45 秒']],
  durDays: [[[2], '2 天']],
  durDaysHours: [[[2, 3], '2 天 3 小時']],
  durHours: [[[3], '3 小時']],
  durHoursMinutes: [[[3, 20], '3 小時 20 分']],
  durMinutes: [[[5], '5 分']],
  historyLimited: [[[['7 天', '500 GiB']], '上限 7 天 · 500 GiB'], [[['500 GiB']], '上限 500 GiB']],
  historyTrimmed: [[['3', '1.0 GiB'], '已刪除 3 個舊片段（1.0 GiB）']],
  tracksSummary: [[[2], '每軌明細（2）']],
  exportsSummary: [[[1], '匯出檔案（1）']],
  keysSummary: [[[2], '解密金鑰（2）']],
  technicalDetail: [[['boom'], '技術細節：boom']],
  decryptLine: [
    [['1', 'video', '缺少這些 KID 的解密金鑰，內容維持加密或被略過。請在下方的「解密金鑰」新增。', ['k1', 'k2']],
      '解密警告（時段 1、軌道群組 video）：缺少這些 KID 的解密金鑰，內容維持加密或被略過。請在下方的「解密金鑰」新增。（KID：k1、k2）'],
    [['', '', '無法解密。', []], '解密警告：無法解密。'],
  ],
  segmentErrorLine: [[['下載片段失敗', 'v1', 7], '最近一次片段錯誤：下載片段失敗（v1 #7）'], [['處理片段失敗', '', 0], '最近一次片段錯誤：處理片段失敗']],
  vodWarningFailed: [[[2], '轉成 VOD 失敗，過程中有 2 個問題。']],
  vodWarningDone: [[[2], '已轉成 VOD，但過程中有 2 個問題，部分內容可能無法播放，或在重啟後遺失。']],
  askActionTitle: [[['重啟', '體育台'], '重啟「體育台」？']],
  stopTitle: [[['體育台'], '停止「體育台」？']],
  vodTitle: [[['體育台'], '把「體育台」轉成 VOD？']],
  vodRetryTitle: [[['體育台'], '再試一次把「體育台」轉成 VOD？']],
  restoreTitle: [[['體育台'], '把「體育台」還原成直播？']],
  restartNote: [[[['來源 URL', '最長保存時間']], '儲存後會重啟此頻道（來源 URL、最長保存時間 已變更），播放會短暫中斷。']],
  channelAdded: [[['體育台'], '已新增頻道「體育台」']],
  savedRestartedFields: [[[['來源 URL']], '已儲存並重啟（來源 URL 已變更）']],
  fixField: [[['無法儲存', '來源 URL'], '無法儲存：請修正「來源 URL」。']],
  keysAdded: [[[2], '已新增 2 把金鑰']],
  saveDeleteTitle: [[['體育台'], '儲存「體育台」並刪除舊片段？']],
  historyToLimited: [
    [[false], '「保留多少歷史」改為「有上限」：頻道重新啟動後，約一分鐘內就會刪除超過上限的舊片段。'],
    [[true], '「保留多少歷史」改為「有上限」：這個設定會在頻道還原成直播後生效，之後約一分鐘內就會刪除超過上限的舊片段。'],
  ],
  historyLowered: [
    [[false], '降低上限：頻道重新啟動後，約一分鐘內就會刪除超過新上限的舊片段。'],
    [[true], '降低上限：這個設定會在頻道還原成直播後生效，之後約一分鐘內就會刪除超過新上限的舊片段。'],
  ],
  historyToWindow: [
    [[false], '「保留多少歷史」改為「只保留直播視窗」：頻道重新啟動後，一存入新片段就會刪除直播視窗以外的舊片段。'],
    [[true], '「保留多少歷史」改為「只保留直播視窗」：這個設定會在頻道還原成直播後生效，之後一存入新片段就會刪除直播視窗以外的舊片段。'],
  ],
  exportLimitsSummary: [[[3], '匯出限制（3）']],
  holeLine: [[['v1', 'p1', '1,000', '#3–5、#9'], '軌道 v1，時段 p1：缺 1,000 段（#3–5、#9）'], [['v1', '', '2', '#3'], '軌道 v1：缺 2 段（#3）']],
  holeRanges: [[[['#3–5', '#9'], false], '#3–5、#9'], [[['#1', '#2'], true], '#1、#2…']],
  sizeLine: [[['2.0 GiB', '10 GiB'], '預估最多 2.0 GiB · 可用空間 10 GiB'], [['2.0 GiB', ''], '預估最多 2.0 GiB · 可用空間未知']],
  estimatedMax: [[['2.0 GiB'], '預估最多 2.0 GiB']],
  segmentCount: [[['1,800'], '1,800 段']],
  optionMuxed: [[['AAC'], '影音合封（內嵌音訊 AAC）'], [[''], '影音合封（內嵌音訊）']],
  includedLine: [[['影像', '', '1080p · H.264 · v1080'], '影像：1080p · H.264 · v1080'], [['音訊', 'v-mux', '英文 · AAC'], '音訊（內嵌於 v-mux）：英文 · AAC']],
  exportLineRunning: [[[42, '1.0 GiB', '2.0 GiB'], '匯出中 42% · 1.0 GiB / 2.0 GiB']],
  exportLineDone: [[['2.0 KiB'], '匯出完成 · 2.0 KiB']],
  exportLineFailed: [[['磁碟已滿，請釋出空間後重新匯出'], '匯出失敗：磁碟已滿，請釋出空間後重新匯出']],
  exportLineOther: [[['排隊中'], '匯出排隊中']],
  exportFailedUnknown: [[['x'], '未知錯誤（x）']],
  sentenceList: [[[['甲', '乙']], '甲；乙']],
  reasonAt: [[['不支援的編碼', 'v1', 'p1'], '不支援的編碼（軌道 v1、時段 p1）'], [['x', 'v1', ''], 'x（軌道 v1）'], [['x', '', 'p1'], 'x（時段 p1）']],
  exportCancelBody: [[['a.mp4'], '「a.mp4」已寫入的部分會刪除，要再匯出得從頭開始。']],
  exportDeleteBody: [[['a.mp4'], '「a.mp4」會從磁碟移除，無法復原。']],
  pollBadResponse: [[['HTTP 502'], 'gateway 回應異常（HTTP 502）']],
  causeWithDetail: [[['無法取得頻道狀態', 'boom'], '無法取得頻道狀態：boom']],
  willRetry: [[['取得頻道狀態逾時'], '取得頻道狀態逾時，將持續重試…']],
  'error:content_keys/malformed_key': [[[1], '第 1 組金鑰格式不正確：每行一組 kid:key，各 32 位十六進位。']],
  'error:content_keys/duplicate_kid': [[[3], '第 3 組金鑰的 KID 和前面重複。']],
  'error:content_keys/key_exists': [[[2], '第 2 組金鑰的 KID 已經有金鑰，不能更改。']],
  withLead: [[['重啟失敗', '找不到這個頻道，可能已經被刪除。'], '重啟失敗：找不到這個頻道，可能已經被刪除。']],
  leadOnly: [[['重啟失敗'], '重啟失敗。']],
};

test('every sentence of the catalogue that takes values says, whole, what the page said before', () => {
  const functions = Object.keys(zhWords).filter(k => typeof zhWords[k] === 'function').sort();
  assert.ok(functions.length > 60, 'the functions were found');
  assert.deepEqual(Object.keys(SENTENCES).sort(), functions, 'a function of the catalogue has no sample, or a sample has no function');
  for (const [key, cases] of Object.entries(SENTENCES)) {
    for (const [args, expected] of cases) assert.equal(i18nNs.t(key, ...args), expected, `${key}(${JSON.stringify(args)})`);
  }
});

// ── The three languages of the admin page ───────────────────────────────────
// en and ja have the keys of zh-Hant, in the same shapes; what they say is held
// whole, below, for every sentence that takes values and for the page's rows.
const loadCatalogues = async () => ({
  'zh-Hant': zhWords,
  en: (await import('./static/admin/js/i18n/en.mjs')).default,
  ja: (await import('./static/admin/js/i18n/ja.mjs')).default,
});
// A function of the catalogue called with real values, for each language that
// takes them. [args, en, ja] and, where a value passed in is itself a word of
// the interface (a label, a lead), [args, en, ja, jaArgs]. A count a sentence
// pluralises on follows the formatted number it prints, as the page passes it.
const SAY = {
  diskFreeLabelOf: [[['500 GiB'], 'Disk free (of 500 GiB)', 'ディスク空き（総容量 500 GiB）']],
  leftoverBoth: [[['1.0 KiB', '2.0 KiB'], 'Data 1.0 KiB · Export 2.0 KiB', 'データ 1.0 KiB · Export 2.0 KiB']],
  leftoverExport: [[['2.0 KiB'], 'Export 2.0 KiB', 'Export 2.0 KiB']],
  lowSpaceWarn: [
    [['12 GiB', '20 GiB'], 'Low disk space: 12 GiB free, below the warning threshold of 20 GiB', 'ディスクの空き容量が少なくなっています：空き 12 GiB、警告のしきい値 20 GiB を下回っています'],
    [['', '20 GiB'], 'Low disk space: below the warning threshold of 20 GiB', 'ディスクの空き容量が少なくなっています：警告のしきい値 20 GiB を下回っています'],
  ],
  lowSpaceHeld: [
    [['1.0 GiB', '5.0 GiB'], 'Not enough disk space (1.0 GiB free), so ingest is paused on all channels. Stored content stays playable and nothing is deleted. Ingest resumes automatically once free space is back to 5.0 GiB.',
      'ディスクの空き容量が不足しています（空き 1.0 GiB）。すべてのチャンネルの取得を一時停止しました。保存済みのコンテンツは再生でき、データは削除されません。空き容量が 5.0 GiB に戻ると自動で再開します。'],
    [['', '5.0 GiB'], 'Not enough disk space, so ingest is paused on all channels. Stored content stays playable and nothing is deleted. Ingest resumes automatically once free space is back to 5.0 GiB.',
      'ディスクの空き容量が不足しています。すべてのチャンネルの取得を一時停止しました。保存済みのコンテンツは再生でき、データは削除されません。空き容量が 5.0 GiB に戻ると自動で再開します。'],
  ],
  playlistsEnded: [[['1', '3', 3], '1/3 playlists ended', '終了したプレイリスト 1/3'], [['1', '1', 1], '1/1 playlist ended', '終了したプレイリスト 1/1']],
  ingestHeld: [
    [['low disk space', '12-22 15:25'], 'Ingest paused: low disk space (since 12-22 15:25)', '取得を一時停止：ディスク容量不足（12-22 15:25 から）', ['ディスク容量不足', '12-22 15:25']],
    [['', ''], 'Ingest paused', '取得を一時停止'],
  ],
  startFailed: [[['12-22 15:25'], 'Last start failed (12-22 15:25)', '前回の起動に失敗（12-22 15:25）'], [[''], 'Last start failed', '前回の起動に失敗']],
  interfaceLanguageIs: [[['English'], 'Interface language: English', '表示言語：English']],
  warnCount: [[[1], '1 warning', '警告 1 件'], [[2], '2 warnings', '警告 2 件']],
  quantity: [[['3.2', 'seg/s'], '3.2 seg/s', '3.2 セグメント/秒', ['3.2', 'セグメント/秒']]],
  unitBytesPerSec: [[['MiB'], 'MiB/s', 'MiB/秒']],
  unitSegments: [[[1], 'segment', 'セグメント'], [[75], 'segments', 'セグメント']],
  unitSegmentsPct: [[[30, 4000], 'segments (30%)', 'セグメント（30%）'], [[100, 1], 'segment (100%)', 'セグメント（100%）']],
  unitSegmentsOfTotal: [[['1,200', 1200], '/ 1,200 segments', '/ 1,200 セグメント'], [['1', 1], '/ 1 segment', '/ 1 セグメント']],
  unitSegmentsBytes: [[['3.0 GiB', 75], 'segments · 3.0 GiB', 'セグメント · 3.0 GiB'], [['2.0 KiB', 1], 'segment · 2.0 KiB', 'セグメント · 2.0 KiB']],
  progVodDone: [[['1,200'], 'Done · 1,200', '完了 · 1,200']],
  progProcessed: [[['1,200'], 'Processed 1,200', '処理済み 1,200']],
  processedSegments: [[['48,213', 48213], 'Processed 48,213 segments', '処理済み 48,213 セグメント'], [['1', 1], 'Processed 1 segment', '処理済み 1 セグメント']],
  rateWithBytes: [[['3.2 seg/s', '1.3 MiB/s'], '3.2 seg/s (1.3 MiB/s)', '3.2 セグメント/秒（1.3 MiB/秒）', ['3.2 セグメント/秒', '1.3 MiB/秒']]],
  etaRemaining: [[['5 min'], 'About 5 min left', '残り約 5 分', ['5 分']]],
  queueDepth: [[['4'], 'Queue 4', 'キュー 4']],
  uptime: [[['2 h 5 min'], 'Uptime 2 h 5 min', '稼働時間 2 時間 5 分', ['2 時間 5 分']]],
  segmentsDropped: [[['1', 1], 'Dropped 1 segment', '1 セグメントを破棄'], [['2', 2], 'Dropped 2 segments', '2 セグメントを破棄']],
  segmentsFailed: [[['1', 1], 'Failed 1 time', '1 回失敗'], [['3', 3], 'Failed 3 times', '3 回失敗']],
  durSeconds: [[[45], '45 s', '45 秒']],
  durDays: [[[2], '2 d', '2 日']],
  durDaysHours: [[[2, 3], '2 d 3 h', '2 日 3 時間']],
  durHours: [[[3], '3 h', '3 時間']],
  durHoursMinutes: [[[3, 5], '3 h 5 min', '3 時間 5 分']],
  durMinutes: [[[5], '5 min', '5 分']],
  historyLimited: [[[['7 d', '500 GiB']], 'Limit 7 d · 500 GiB', '上限 7 日 · 500 GiB', [['7 日', '500 GiB']]], [[['500 GiB']], 'Limit 500 GiB', '上限 500 GiB']],
  historyTrimmed: [[['1', '1.0 GiB', 1], 'Deleted 1 old segment (1.0 GiB)', '古いセグメントを 1 個削除（1.0 GiB）'], [['3', '1.0 GiB', 3], 'Deleted 3 old segments (1.0 GiB)', '古いセグメントを 3 個削除（1.0 GiB）']],
  tracksSummary: [[[2], 'Per-track details (2)', 'トラック別の詳細（2）']],
  exportsSummary: [[[1], 'Exports (1)', 'エクスポートファイル（1）']],
  keysSummary: [[[2], 'Decryption keys (2)', '復号キー（2）']],
  technicalDetail: [[['boom'], 'Technical details: boom', '技術的な詳細：boom']],
  decryptLine: [
    [['1', 'video', 'The decryption keys for these KIDs are missing.', ['k1', 'k2']], 'Decryption warning (period 1, track group video): The decryption keys for these KIDs are missing. (KID: k1, k2)',
      '復号の警告（ピリオド 1、トラックグループ video）：これらの KID の復号キーがありません。（KID：k1、k2）', ['1', 'video', 'これらの KID の復号キーがありません。', ['k1', 'k2']]],
    [['', '', 'The content cannot be decrypted.', []], 'Decryption warning: The content cannot be decrypted.', '復号の警告：復号できません。', ['', '', '復号できません。', []]],
  ],
  segmentErrorLine: [
    [['Downloading a segment failed', 'v1', 7], 'Latest segment error: Downloading a segment failed (v1 #7)', '直近のセグメントエラー：セグメントのダウンロードに失敗（v1 #7）', ['セグメントのダウンロードに失敗', 'v1', 7]],
    [['Processing a segment failed', '', 0], 'Latest segment error: Processing a segment failed', '直近のセグメントエラー：セグメントの処理に失敗', ['セグメントの処理に失敗', '', 0]],
  ],
  vodWarningFailed: [[[1], 'VOD conversion failed, with 1 issue along the way.', 'VOD 変換に失敗しました。途中で 1 件の問題がありました。'], [[2], 'VOD conversion failed, with 2 issues along the way.', 'VOD 変換に失敗しました。途中で 2 件の問題がありました。']],
  vodWarningDone: [
    [[1], 'Converted to VOD, but with 1 issue along the way. Some content may not play, or may be lost after a restart.', 'VOD に変換しましたが、途中で 1 件の問題がありました。一部のコンテンツは再生できないか、再起動後に失われる可能性があります。'],
    [[2], 'Converted to VOD, but with 2 issues along the way. Some content may not play, or may be lost after a restart.', 'VOD に変換しましたが、途中で 2 件の問題がありました。一部のコンテンツは再生できないか、再起動後に失われる可能性があります。'],
  ],
  askActionTitle: [[['Restart', 'Sports'], 'Restart "Sports"?', '「Sports」を再起動しますか？', ['再起動', 'Sports']]],
  stopTitle: [[['Sports'], 'Stop "Sports"?', '「Sports」を停止しますか？']],
  vodTitle: [[['Sports'], 'Convert "Sports" to VOD?', '「Sports」を VOD に変換しますか？']],
  vodRetryTitle: [[['Sports'], 'Try converting "Sports" to VOD again?', '「Sports」の VOD 変換をもう一度試しますか？']],
  restoreTitle: [[['Sports'], 'Restore "Sports" to live?', '「Sports」をライブに戻しますか？']],
  restartNote: [[[['Source URL', 'Maximum age']], 'Saving restarts this channel (Source URL, Maximum age changed), and playback is briefly interrupted.',
    '保存するとこのチャンネルを再起動します（ソース URL、最長保持期間 を変更）。再生は一時的に中断されます。', [['ソース URL', '最長保持期間']]]],
  channelAdded: [[['Sports'], 'Channel "Sports" added', 'チャンネル「Sports」を追加しました']],
  savedRestartedFields: [[[['Source URL']], 'Saved and restarted (Source URL changed)', '保存して再起動しました（ソース URL を変更）', [['ソース URL']]]],
  fixField: [[['Could not save', 'Source URL'], 'Could not save: please fix "Source URL".', '保存できませんでした：「ソース URL」を修正してください。', ['保存できませんでした', 'ソース URL']]],
  keysAdded: [[[1], 'Added 1 key', 'キーを 1 個追加しました'], [[2], 'Added 2 keys', 'キーを 2 個追加しました']],
  saveDeleteTitle: [[['Sports'], 'Save "Sports" and delete old segments?', '「Sports」を保存し、古いセグメントを削除しますか？']],
  historyToLimited: [
    [[false], '"How much history to keep" changes to "Limited": after the channel restarts, segments over the limit are deleted within about a minute.',
      '「履歴の保持量」を「上限あり」に変更します：チャンネルの再起動後、約 1 分以内に上限を超えた古いセグメントが削除されます。'],
    [[true], '"How much history to keep" changes to "Limited": this takes effect once the channel is restored to live, and then segments over the limit are deleted within about a minute.',
      '「履歴の保持量」を「上限あり」に変更します：この設定はチャンネルをライブに戻したあとに有効になり、その後約 1 分以内に上限を超えた古いセグメントが削除されます。'],
  ],
  historyLowered: [
    [[false], 'Lowering the limit: after the channel restarts, segments over the new limit are deleted within about a minute.', '上限を下げます：チャンネルの再起動後、約 1 分以内に新しい上限を超えた古いセグメントが削除されます。'],
    [[true], 'Lowering the limit: this takes effect once the channel is restored to live, and then segments over the new limit are deleted within about a minute.',
      '上限を下げます：この設定はチャンネルをライブに戻したあとに有効になり、その後約 1 分以内に新しい上限を超えた古いセグメントが削除されます。'],
  ],
  historyToWindow: [
    [[false], '"How much history to keep" changes to "Live window only": after the channel restarts, segments outside the live window are deleted as soon as a new segment is stored.',
      '「履歴の保持量」を「ライブウィンドウのみ」に変更します：チャンネルの再起動後、新しいセグメントを保存した時点でライブウィンドウ外の古いセグメントが削除されます。'],
    [[true], '"How much history to keep" changes to "Live window only": this takes effect once the channel is restored to live, and then segments outside the live window are deleted as soon as a new segment is stored.',
      '「履歴の保持量」を「ライブウィンドウのみ」に変更します：この設定はチャンネルをライブに戻したあとに有効になり、その後新しいセグメントを保存した時点でライブウィンドウ外の古いセグメントが削除されます。'],
  ],
  exportLimitsSummary: [[[3], 'Export limits (3)', 'エクスポートの制限（3）']],
  holeLine: [
    [['v1', 'p1', '1,000', '#3–5, #9', 1000], 'Track v1, period p1: 1,000 segments missing (#3–5, #9)', 'トラック v1、ピリオド p1：1,000 セグメントが欠落（#3–5、#9）', ['v1', 'p1', '1,000', '#3–5、#9', 1000]],
    [['v1', '', '1', '#3', 1], 'Track v1: 1 segment missing (#3)', 'トラック v1：1 セグメントが欠落（#3）'],
  ],
  holeRanges: [[[['#3–5', '#9'], false], '#3–5, #9', '#3–5、#9'], [[['#1', '#2'], true], '#1, #2…', '#1、#2…']],
  sizeLine: [[['2.0 GiB', '10 GiB'], 'Estimated up to 2.0 GiB · free space 10 GiB', '推定最大 2.0 GiB · 空き容量 10 GiB'], [['2.0 GiB', ''], 'Estimated up to 2.0 GiB · free space unknown', '推定最大 2.0 GiB · 空き容量は不明']],
  estimatedMax: [[['2.0 GiB'], 'Estimated up to 2.0 GiB', '推定最大 2.0 GiB']],
  segmentCount: [[['1', 1], '1 segment', '1 セグメント'], [['1,800', 1800], '1,800 segments', '1,800 セグメント']],
  optionMuxed: [[['AAC'], 'Muxed (embedded audio AAC)', '映像・音声一体（埋め込み音声 AAC）'], [[''], 'Muxed (embedded audio)', '映像・音声一体（埋め込み音声）']],
  includedLine: [
    [['Video', '', '1080p · H.264 · v1080'], 'Video: 1080p · H.264 · v1080', '映像：1080p · H.264 · v1080', ['映像', '', '1080p · H.264 · v1080']],
    [['Audio', 'v-mux', 'English · AAC'], 'Audio (embedded in v-mux): English · AAC', '音声（v-mux に埋め込み）：英語 · AAC', ['音声', 'v-mux', '英語 · AAC']],
  ],
  exportLineRunning: [[[42, '1.0 GiB', '2.0 GiB'], 'Exporting 42% · 1.0 GiB / 2.0 GiB', 'エクスポート中 42% · 1.0 GiB / 2.0 GiB']],
  exportLineDone: [[['2.0 KiB'], 'Export completed · 2.0 KiB', 'エクスポート完了 · 2.0 KiB']],
  exportLineFailed: [[['The disk is full; free up some space and export again'], 'Export failed: The disk is full; free up some space and export again',
    'エクスポート失敗：ディスクがいっぱいです。容量を空けてからエクスポートし直してください', ['ディスクがいっぱいです。容量を空けてからエクスポートし直してください']]],
  exportLineOther: [[['Queued'], 'Export queued', 'エクスポート待機中', ['待機中']]],
  exportFailedUnknown: [[['x'], 'Unknown error (x)', '不明なエラー（x）']],
  sentenceList: [[[['A', 'B']], 'A; B', 'A；B']],
  reasonAt: [
    [['Unsupported codec', 'v1', 'p1'], 'Unsupported codec (track v1, period p1)', '対応していないコーデックです（トラック v1、ピリオド p1）', ['対応していないコーデックです', 'v1', 'p1']],
    [['x', 'v1', ''], 'x (track v1)', 'x（トラック v1）'], [['x', '', 'p1'], 'x (period p1)', 'x（ピリオド p1）'],
  ],
  exportCancelBody: [[['a.mp4'], 'The part of "a.mp4" written so far is deleted; exporting again starts from the beginning.', '「a.mp4」のこれまでに書き込んだ分は削除され、もう一度エクスポートするには最初からやり直しになります。']],
  exportDeleteBody: [[['a.mp4'], '"a.mp4" is removed from disk and cannot be recovered.', '「a.mp4」はディスクから削除され、元に戻せません。']],
  pollBadResponse: [[['HTTP 502'], 'Unexpected gateway response (HTTP 502)', 'gateway の応答が異常です（HTTP 502）']],
  causeWithDetail: [[['Could not get the channel status', 'boom'], 'Could not get the channel status: boom', 'チャンネルの状態を取得できません：boom', ['チャンネルの状態を取得できません', 'boom']]],
  willRetry: [[['Getting the channel status timed out'], 'Getting the channel status timed out; will keep retrying…', 'チャンネルの状態の取得がタイムアウトしました。再試行を続けます…', ['チャンネルの状態の取得がタイムアウトしました']]],
  'error:content_keys/malformed_key': [[[1], 'Key 1 is not valid: one kid:key per line, each 32 hex digits.', '1 組目のキーの形式が正しくありません。1 行に 1 組の kid:key で、それぞれ 32 桁の 16 進数です。']],
  'error:content_keys/duplicate_kid': [[[3], 'The KID of key 3 repeats an earlier one.', '3 組目のキーの KID が前のものと重複しています。']],
  'error:content_keys/key_exists': [[[2], 'The KID of key 2 already has a key and cannot be changed.', '2 組目のキーの KID にはすでにキーがあり、変更できません。']],
  withLead: [[['Restart failed', 'This channel was not found; it may have been deleted.'], 'Restart failed: This channel was not found; it may have been deleted.',
    '再起動失敗：このチャンネルが見つかりません。すでに削除された可能性があります。', ['再起動失敗', 'このチャンネルが見つかりません。すでに削除された可能性があります。']]],
  leadOnly: [[['Restart failed'], 'Restart failed.', '再起動失敗。', ['再起動失敗']]],
};
// Each call of SAY, per language: [key, args, expected].
const sayCases = code => Object.entries(SAY).flatMap(([key, cases]) => cases.map(([args, en, ja, jaArgs]) =>
  code === 'en' ? [key, args, en] : [key, jaArgs || args, ja]));
const functionKeys = c => Object.keys(c['zh-Hant']).filter(k => typeof c['zh-Hant'][k] === 'function');
// Every text of a catalogue: the strings, and each function called with its samples.
const textsOfCatalogue = (c, code) => [
  ...Object.entries(c[code]).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, v, []]),
  ...sayCases(code).map(([key, args]) => [key, c[code][key](...args), args]),
];

test('the three catalogues have the same keys, a key is a function in all three or in none, with the same parameters, and each function has samples', async () => {
  const c = await loadCatalogues();
  const keys = Object.keys(c['zh-Hant']).sort();
  assert.ok(keys.length > 350, 'the catalogue was read');
  for (const code of ['en', 'ja']) assert.deepEqual(Object.keys(c[code]).sort(), keys, code);
  for (const key of keys) {
    const shapes = Object.values(c).map(cat => (typeof cat[key] === 'function' ? cat[key].length : null));
    assert.equal(new Set(shapes).size, 1, `${key}: ${shapes}`);
    assert.ok(['string', 'function'].includes(typeof c['zh-Hant'][key]), key);
  }
  assert.deepEqual(Object.keys(SAY).sort(), functionKeys(c).sort(), 'a function has no sample, or a sample has no function');
  for (const key of Object.keys(SAY)) for (const [args] of SAY[key]) assert.equal(args.length, c['zh-Hant'][key].length, `${key}: a sample gives every parameter`);
  // Every key the markup or the code names is in all three (the zh-Hant case is tested above).
  for (const key of [...markupKeys(), ...codeKeys()]) for (const code of ['en', 'ja']) assert.ok(Object.hasOwn(c[code], key), `${code} lacks ${key}`);
});

// Texts that are the same in Traditional Chinese and in Japanese, for the samples above: the same
// two characters (停止, 字幕, 失敗, 正常, 異常, 中止, 容量上限, a figure with 分 or 秒), Latin
// words both pages keep (VOD, Export), and a sentence that only joins its values with the
// full-width punctuation both use (、 ： （ ）, a slash), where the values are the same.
const SAME_IN_JAPANESE = [
  'abort', 'actionStop', 'causeWithDetail', 'durMinutes', 'durSeconds', 'exportFailedPlain', 'exportState:failed', 'field:history_max_bytes',
  'group:healthy', 'historyLimited', 'holeRanges', 'leadOnly', 'leftoverExport', 'media:subtitle', 'media:text', 'mode:degraded', 'mode:vod',
  'quantity', 'rateWithBytes', 'sentenceList', 'stopFailed', 'unitBytesPerSec', 'withLead',
];

test('en has no Chinese, Japanese or full-width character, and ja repeats no Traditional Chinese text but a short list of the same words', async () => {
  const c = await loadCatalogues();
  for (const [key, text] of textsOfCatalogue(c, 'en')) {
    assert.ok(!CJK.test(text), `en ${key}: ${text}`);
    assert.ok(text.trim(), `en ${key} is empty`);
  }
  const zh = new Map();
  for (const [key, text, args] of textsOfCatalogue(c, 'ja')) {
    assert.ok(text.trim(), `ja ${key} is empty`);
    // Chinese, called with the values Japanese was: the same word or the same words in both?
    zh.set(key, typeof c['zh-Hant'][key] === 'function' ? c['zh-Hant'][key](...args) : c['zh-Hant'][key]);
  }
  const same = [...new Set(textsOfCatalogue(c, 'ja').filter(([key, text]) => zh.get(key) === text).map(([key]) => key))];
  assert.deepEqual(same.sort(), [...SAME_IN_JAPANESE].sort());
  // ja leaves in Latin letters what the Chinese page does: its words are Japanese, not copied from the Chinese page.
  assert.ok(textsOfCatalogue(c, 'ja').filter(([, text]) => /[\u3040-\u30ff]/.test(text)).length > 300, 'ja is mostly kana');
});

test('every sentence that takes values, whole, in English and in Japanese; the English plurals settle themselves', async () => {
  const { t, setLanguage } = i18nNs;
  for (const code of ['en', 'ja']) {
    setLanguage(code);
    for (const [key, args, expected] of sayCases(code)) assert.equal(t(key, ...args), expected, `${code} ${key}(${JSON.stringify(args)})`);
  }
  // The English cases name both numbers of a count; the plural never depends on the formatted text.
  setLanguage('en');
  assert.deepEqual([0, 1, 2].map(n => t('warnCount', n)), ['0 warnings', '1 warning', '2 warnings']);
  assert.deepEqual([[0, '0'], [1, '1'], [1200, '1,200']].map(([n, shown]) => t('segmentCount', shown, n)), ['0 segments', '1 segment', '1,200 segments']);
});

test('the server\'s codes read as text in every language: its errors, Export reasons and failures, channel modes and Export states', async () => {
  const { setLanguage } = i18nNs;
  const c = await loadCatalogues();
  const serverErrors = new Set(names.errors.map(errorKey));
  const exportCodes = new Set([...names.export_reason_codes, ...names.export_failure_codes]);
  for (const code of Object.keys(c)) {
    setLanguage(code);
    // An error: a text of its own (the server's words only as the detail), unless it is one the operator does not meet.
    for (const err of names.errors) {
      const key = errorKey(err);
      const f = fmt.failureText('', { message: 'server words', code: err.code, field: err.field, item: 1 });
      if (NO_TEXT[key]) { assert.equal(f.detail, 'server words', `${code} ${key} has text now`); continue; }
      assert.equal(f.detail, '', `${code} ${key} has no text`);
      assert.ok(f.text && !f.text.includes(err.code), `${code} ${key} reads as ${JSON.stringify(f.text)}`);
    }
    // An Export's reason or failure.
    for (const exportCode of exportCodes) {
      for (const err of [{ code: exportCode }, { code: exportCode, detail: 'd' }]) {
        const { text } = fmt.exportErrorText(err);
        assert.ok(text && !text.includes(exportCode), `${code} ${exportCode} renders as ${JSON.stringify(text)}`);
      }
    }
    for (const mode of names.modes) assert.notEqual(fmt.modeLabel(mode), mode, `${code} ${mode} has no label`);
    for (const state of names.export_states) assert.notEqual(fmt.exportStateLabel(state), state, `${code} ${state} has no label`);
    // The tables hold only codes the server has, written as it writes them, and the same codes in each language.
    const codes = table => Object.keys(c[code]).filter(k => k.startsWith(`${table}:`)).map(k => k.slice(table.length + 1));
    for (const e of codes('error')) assert.ok(serverErrors.has(e) || e === 'unauthorized' || !e.includes('/'), `${code} error:${e} is not a code the Go side defines`);
    for (const table of ['reason', 'failure']) for (const e of codes(table)) assert.ok(exportCodes.has(e), `${code} ${table}:${e} is not an Export code of the Go side`);
    assert.deepEqual(codes('exportState').sort(), [...names.export_states].sort(), code);
    for (const mode of names.modes) assert.ok(codes('mode').includes(mode), `${code} mode:${mode}`);
  }
});

// What main.js does at start-up, on a document with one template, for the language the browser gives it.
function bootMain(globals) {
  const noop = () => {};
  const node = () => Object.assign(fakeEl(), { querySelector: () => null });
  const filled = [];
  const content = { querySelectorAll: () => [{ getAttributeNames: () => ['data-t'], getAttribute: () => 'cancel', set textContent(v) { filled.push(v); } }] };
  const documentElement = {};
  const document = {
    getElementById: node, querySelector: node, createElement: fakeEl, hidden: false, addEventListener: noop, documentElement,
    querySelectorAll: sel => (sel === 'template' ? [{ content }] : []),
  };
  loadMain(document, globals);
  return { documentElement, document, filled };
}

test('the page picks its language at start-up: a valid ?lang=, else the browser\'s saved preference, else its languages; <html lang>, the title, a template and a row follow', async () => {
  const c = await loadCatalogues();
  const store = value => ({ getItem: key => (key === 'sluice.lang' ? value : 'other') });
  const throwing = { getItem() { throw new Error('blocked'); } };
  const status = { running: true, mode: 'live', progress: { segments_per_sec: 2 } };
  const cases = [
    // [what the browser gives, the language it comes out in]
    [{ search: '?lang=en', storage: store('ja'), languages: ['zh-TW'] }, 'en'],
    [{ search: '?lang=ja', storage: store('en'), languages: ['zh-TW'] }, 'ja'],
    [{ search: '?lang=zh-Hant', storage: store('en'), languages: ['ja'] }, 'zh-Hant'],
    [{ search: '?lang=fr', storage: store('ja'), languages: ['en'] }, 'ja'],
    [{ search: '', storage: store('ja'), languages: ['zh-TW'] }, 'ja'],
    [{ search: '', storage: store('en'), languages: ['ja'] }, 'en'],
    [{ search: '', storage: store('xx'), languages: ['fr', 'ja'] }, 'ja'],
    [{ search: '', storage: store(null), languages: ['en-GB', 'ja'] }, 'en'],
    [{ search: '', storage: throwing, languages: ['zh-TW'] }, 'zh-Hant'],
    [{ search: '', storage: undefined, languages: ['zh-CN'] }, 'zh-Hant'],
    [{ search: '', storage: undefined, languages: ['fr'] }, 'en'],
    [{ search: '', storage: undefined, languages: [] }, 'en'],
  ];
  const rate = { en: 'seg/s', ja: 'セグメント/秒', 'zh-Hant': '段/秒' };
  const duration = { en: '2 h 5 min', ja: '2 時間 5 分', 'zh-Hant': '2 小時 5 分' };
  for (const [given, code] of cases) {
    i18nNs.setLanguage(code === 'en' ? 'ja' : 'en'); // a start-up does not depend on what the module held before
    const { documentElement, document, filled } = bootMain(pageGlobals(given));
    const label = JSON.stringify({ ...given, storage: given.storage && 'storage' });
    assert.equal(i18nNs.language(), code, label);
    assert.equal(documentElement.lang, code, label);
    assert.equal(document.title, c[code].pageTitle, label);
    assert.deepEqual(filled, [c[code].cancel], label);
    // A row and a time written after it are in that language.
    assert.equal(itemView('c', { title: 'T' }, status).refs.statRateU.text, rate[code], label);
    assert.equal(fmt.duration(7500), duration[code], label);
  }
});

test('the language of the page is chosen before anything is drawn: main.js sets it ahead of the first fill and the first request', () => {
  const src = fs.readFileSync(`${ADMIN_DIR}/js/main.js`, 'utf8');
  const at = text => { const i = src.indexOf(text); assert.ok(i >= 0, text); return i; };
  assert.ok(at('setLanguage(languageForPage({ search: location.search, storage: browserStorage(), languages: navigator.languages }))') < at('fillTexts(document)'));
  assert.ok(at('fillTexts(document)') < at('const poller = createPoller'));
  assert.ok(at('document.documentElement.lang = language()') < at('document.title = t('));
});

// mainDefaults against main.js's source: the specifiers of its import lines, the
// names those lines list and, for `* as x`, each `x.<name>` in the rest of the
// source with its comment blocks and comment lines taken out.
test('the stand-ins loadMain starts from match what main.js imports and reads, name for name', () => {
  const src = fs.readFileSync(`${ADMIN_DIR}/js/main.js`, 'utf8');
  const importLine = /^import ([^;]+?) from '([^']+)';\n/gm;
  const code = src.replace(importLine, '').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  const reads = new Map([...src.matchAll(importLine)].map(([, what, from]) => {
    const star = what.match(/^\* as (\w+)$/);
    const names = star ? [...code.matchAll(new RegExp(`\\b${star[1]}\\.(\\w+)`, 'g'))].map(m => m[1])
      : what.replace(/[{}]/g, '').split(',').map(n => n.trim()).filter(Boolean);
    return [from, new Set(names)];
  }));
  const defaults = mainDefaults();
  const missing = [], extra = [];
  for (const [from, names] of reads) {
    if (!Object.hasOwn(defaults, from)) { missing.push(from); continue; }
    for (const name of names) if (!(name in defaults[from])) missing.push(`${from} ${name}`);
  }
  for (const [from, standIn] of Object.entries(defaults)) {
    if (!reads.has(from)) { extra.push(from); continue; }
    if (MAIN_REAL.includes(from)) continue;
    for (const name of Object.keys(standIn)) if (!reads.get(from).has(name)) extra.push(`${from} ${name}`);
  }
  assert.deepEqual(missing, [], `main.js reads these, mainDefaults lacks them: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `mainDefaults holds these, main.js does not read them: ${extra.join(', ')}`);
});

test('loadMain refuses a specifier main.js does not import, and passes a whole() replacement as it is', () => {
  assert.throws(() => loadMain({}, {}, { './item.js': {} }), /main\.js has no stand-in for \.\/item\.js/);
  assert.throws(() => loadMain({}, {}, { './items.js': whole({}) }), /imports channelFor from \.\/items\.js, which the test does not give/);
  const { document } = bootMain(pageGlobals());
  assert.doesNotThrow(() => loadMain(document, pageGlobals(), { './items.js': {} }));
});

// The rows the page draws, in English and in Japanese, from the same data as the Chinese rows above.
test('a row, a state tag, the warnings and a failed start say what they hold in English and in Japanese', () => {
  const ago = (3 * 3600 + 21 * 60 + 5) * 1000;
  const p = { segments_stored: 1200, bytes_stored: 5 * 1024 ** 3, segments_per_sec: 2, bytes_per_sec: 1048576, started_at: new Date(Date.now() - ago).toISOString() };
  const status = {
    live: { running: true, mode: 'live', progress: p },
    idle: { running: true, mode: 'live', progress: { ...p, segments_per_sec: 0, bytes_per_sec: 0 } },
    total: { running: true, mode: 'static_ingesting', progress: { ...p, total_segments: 4000, total_known: true } },
    floor: { running: true, mode: 'static_ingesting', progress: { ...p, total_segments: 4000, total_known: true, total_capped: true } },
    none: { running: true, mode: 'static_ingesting', progress: { ...p, bytes_stored: 2048 } },
    one: { running: true, mode: 'static_ingesting', progress: { ...p, segments_stored: 1, bytes_stored: 2048 } },
    transitioning: { running: true, mode: 'transitioning', progress: p },
    vod: { running: true, mode: 'vod', progress: { ...p, total_segments: 1200, total_known: true } },
    fewer: { running: true, mode: 'vod', progress: { ...p, total_segments: 1500, total_known: true } },
    stopped: { running: false, stopped: true, mode: 'live', progress: p },
  };
  const want = {
    en: {
      live: { rate: '2.0 seg/s', bw: '1.0 MiB/s', head: null, bar: false, stored: '5.0 GiB', up: '3 h 21 min', none: [] },
      idle: { rate: '—', bw: '—', head: null, bar: false, stored: '5.0 GiB', up: '3 h 21 min', none: ['rate', 'bw'] },
      total: { rate: null, bw: null, head: '1,200 / 4,000 segments (30%)', bar: true, stored: '5.0 GiB', up: '3 h 21 min', none: [] },
      floor: { rate: null, bw: null, head: '1,200 / ≥4,000 segments (the source has too many, so the total is a lower bound)', bar: false, stored: '5.0 GiB', up: '3 h 21 min', none: [] },
      none: { rate: null, bw: null, head: 'Processed 1,200 segments · 2.0 KiB', bar: false, stored: '2.0 KiB', up: '3 h 21 min', none: [] },
      one: { rate: null, bw: null, head: 'Processed 1 segment · 2.0 KiB', bar: false, stored: '2.0 KiB', up: '3 h 21 min', none: [] },
      transitioning: { rate: null, bw: null, head: 'Converting to VOD…', bar: true, stored: '5.0 GiB', up: '3 h 21 min', none: [] },
      vod: { rate: null, bw: null, head: 'Done · 1,200 segments', bar: false, stored: '5.0 GiB', up: '3 h 21 min', none: [] },
      fewer: { rate: null, bw: null, head: 'Done · 1,200 / 1,500 segments', bar: false, stored: '5.0 GiB', up: '3 h 21 min', none: [] },
      stopped: { rate: '—', bw: '—', head: null, bar: false, stored: '—', up: '', none: ['rate', 'bw', 'stored'] },
    },
    ja: {
      live: { rate: '2.0 セグメント/秒', bw: '1.0 MiB/秒', head: null, bar: false, stored: '5.0 GiB', up: '3 時間 21 分', none: [] },
      idle: { rate: '—', bw: '—', head: null, bar: false, stored: '5.0 GiB', up: '3 時間 21 分', none: ['rate', 'bw'] },
      total: { rate: null, bw: null, head: '1,200 / 4,000 セグメント（30%）', bar: true, stored: '5.0 GiB', up: '3 時間 21 分', none: [] },
      floor: { rate: null, bw: null, head: '1,200 / ≥4,000 セグメント（ソース側の数が多すぎるため、合計は下限値）', bar: false, stored: '5.0 GiB', up: '3 時間 21 分', none: [] },
      none: { rate: null, bw: null, head: '処理済み 1,200 セグメント · 2.0 KiB', bar: false, stored: '2.0 KiB', up: '3 時間 21 分', none: [] },
      one: { rate: null, bw: null, head: '処理済み 1 セグメント · 2.0 KiB', bar: false, stored: '2.0 KiB', up: '3 時間 21 分', none: [] },
      transitioning: { rate: null, bw: null, head: 'VOD に変換中…', bar: true, stored: '5.0 GiB', up: '3 時間 21 分', none: [] },
      vod: { rate: null, bw: null, head: '完了 · 1,200 セグメント', bar: false, stored: '5.0 GiB', up: '3 時間 21 分', none: [] },
      fewer: { rate: null, bw: null, head: '完了 · 1,200 / 1,500 セグメント', bar: false, stored: '5.0 GiB', up: '3 時間 21 分', none: [] },
      stopped: { rate: '—', bw: '—', head: null, bar: false, stored: '—', up: '', none: ['rate', 'bw', 'stored'] },
    },
  };
  const tags = {
    en: { live: 'Live', degraded: 'Problem', stopped: 'Stopped', not_running: 'Not running', vod: 'VOD', static_ingesting: 'Downloading', transitioning: 'Converting to VOD', vod_failed: 'VOD conversion failed' },
    ja: { live: 'ライブ', degraded: '異常', stopped: '停止済み', not_running: '未稼働', vod: 'VOD', static_ingesting: 'ダウンロード中', transitioning: 'VOD に変換中', vod_failed: 'VOD 変換失敗' },
  };
  const groups = { en: ['Needs attention', 'Healthy', 'Not running'], ja: ['要対応', '正常', '未稼働'] };
  const decrypt = [
    { period: '', adaptation_set: '1', kind: 'missing_key', kids: ['2020'], message: 'no content key held for these KIDs' },
    { period: '', kind: 'key_unmatched', kids: ['3030'], message: 'no init segment of this channel uses these keys' },
  ];
  const at = new Date(new Date().getFullYear(), 5, 8, 10, 15).toISOString();
  const failedStart = { running: false, stopped: false, actions: ['restart', 'delete'], start_failure: { message: 'recover: both exist', at } };
  const warnings = {
    en: { one: '1 warning', two: '2 warnings', decrypt: ['Decryption warning (period —, track group 1): The decryption keys for these KIDs are missing, so the content stays encrypted or is skipped. Add them under "Decryption keys" below. (KID: 2020)'],
      start: `Last start failed (${fmt.shortTime(at)})`, label: 'Technical details: recover: both exist', button: 'Start' },
    ja: { one: '警告 1 件', two: '警告 2 件', decrypt: ['復号の警告（ピリオド —、トラックグループ 1）：これらの KID の復号キーがないため、コンテンツは暗号化されたままか、スキップされます。下の「復号キー」から追加してください。（KID：2020）'],
      start: `前回の起動に失敗（${fmt.shortTime(at)}）`, label: '技術的な詳細：recover: both exist', button: '起動' },
  };
  for (const code of ['en', 'ja']) {
    i18nNs.setLanguage(code);
    for (const [name, st] of Object.entries(status)) assert.deepEqual(rowOf(st), want[code][name], `${code} ${name}`);
    // The tag of a state, the group headings, the figure cells' hidden names.
    for (const [mode, text] of Object.entries(tags[code])) assert.equal(fmt.modeLabel(mode), text, `${code} ${mode}`);
    assert.equal(view({ running: true, mode: 'live', progress: p }).modeBadge.text, tags[code].live);
    assert.equal(view({ running: false, stopped: true }).modeBadge.text, tags[code].stopped);
    assert.equal(view({ running: false, stopped: false }).modeBadge.text, tags[code].not_running);
    assert.equal(view({ running: true, mode: 'live', progress: { ...p, source_error: { stage: 'manifest', message: 'm' } } }).modeBadge.text, tags[code].degraded);
    assert.deepEqual(itemViewModule.groupChannels({ a: { config: {}, status: { running: true, progress: { source_error: { stage: 'manifest' } } } }, b: { config: {}, status: { running: true } }, c: { config: {}, status: { running: false } } }).map(g => g.label), groups[code]);
    // A live channel counts its segments in the detail, one or many.
    assert.deepEqual([1, 48213].map(n => view({ running: true, mode: 'live', progress: { ...p, segments_stored: n } }).factSegs.text),
      code === 'en' ? ['Processed 1 segment', 'Processed 48,213 segments'] : ['処理済み 1 セグメント', '処理済み 48,213 セグメント'], code);
    // One warning and two: the count in the row.
    const one = view({ running: true, mode: 'live', decrypt_warnings: [decrypt[0]] });
    const two = view({ running: true, mode: 'live', decrypt_warnings: decrypt });
    assert.deepEqual([one.warnCount.text, two.warnCount.text], [warnings[code].one, warnings[code].two], code);
    assert.deepEqual(entriesOf(one.decryptWarning), [[warnings[code].decrypt[0], 'no content key held for these KIDs']], code);
    // A failed start: the sentence, the server's words, and the label that names them.
    const failed = view(failedStart);
    assert.deepEqual(entriesOf(failed.startFailure), [[warnings[code].start, 'recover: both exist']], code);
    assert.equal(failed.primaryBtn.text, warnings[code].button, code);
    assert.equal(i18nNs.t('technicalDetail', 'recover: both exist'), warnings[code].label, code);
    const toast = toastDom();
    toast.ctx.showMsg('x', 'err', { detail: 'channel is not in VOD mode' });
    assert.equal(toast.el('msgDetail').textContent, `${code === 'en' ? 'Technical details' : '技術的な詳細'}${code === 'en' ? ': ' : '：'}channel is not in VOD mode`, code);
  }
});

test('durations, rates and stored sizes read in English and in Japanese as the language writes them, and the figure and its unit come apart without splitting text', () => {
  const cases = {
    en: { sec: '45 s', dh: '2 d 3 h', d: '2 d', h: '3 h', hm: '3 h 5 min', m: '5 min', seg: '2.0 seg/s', segBig: '12 seg/s', bytes: '1.5 MiB/s', parts: ['seg/s', 'MiB/s'] },
    ja: { sec: '45 秒', dh: '2 日 3 時間', d: '2 日', h: '3 時間', hm: '3 時間 5 分', m: '5 分', seg: '2.0 セグメント/秒', segBig: '12 セグメント/秒', bytes: '1.5 MiB/秒', parts: ['セグメント/秒', 'MiB/秒'] },
    'zh-Hant': { sec: '45 秒', dh: '2 天 3 小時', d: '2 天', h: '3 小時', hm: '3 小時 5 分', m: '5 分', seg: '2.0 段/秒', segBig: '12 段/秒', bytes: '1.5 MiB/秒', parts: ['段/秒', 'MiB/秒'] },
  };
  for (const [code, want] of Object.entries(cases)) {
    i18nNs.setLanguage(code);
    assert.deepEqual([45, 2 * 86400 + 3 * 3600, 2 * 86400, 3 * 3600, 3 * 3600 + 5 * 60 + 40, 5 * 60 + 20].map(fmt.duration),
      [want.sec, want.dh, want.d, want.h, want.hm, want.m], code);
    assert.deepEqual([fmt.segRate(2), fmt.segRate(12), fmt.byteRate(1.5 * 1048576), fmt.segRate(0), fmt.byteRate(0)], [want.seg, want.segBig, want.bytes, '', ''], code);
    // The figure and the unit are two values, whatever order the language puts them in.
    assert.deepEqual(plain([fmt.segRateParts(2), fmt.byteRateParts(1.5 * 1048576), fmt.byteParts(34.2 * 1024 ** 3), fmt.segRateParts(0), fmt.byteRateParts(0)]),
      [{ num: '2.0', unit: want.parts[0] }, { num: '1.5', unit: want.parts[1] }, { num: '34', unit: 'GiB' }, null, null], code);
    const live = view({ running: true, mode: 'live', progress: { segments_per_sec: 2, bytes_per_sec: 1.5 * 1048576, bytes_stored: 3 * 1024 ** 2 } });
    assert.deepEqual([live.statRate.text, live.statRateU.text, live.statBw.text, live.statBwU.text, live.statBytes.text, live.statBytesU.text],
      ['2.0', want.parts[0], '1.5', want.parts[1], '3.0', 'MiB'], code);
    const sum = dashboard.summaryView({ total: 1, running: 1, bytesPerSec: 1.5 * 1048576, degraded: 0, live: 1, ingesting: 0, vod: 0, stopped: 0 }).throughput;
    assert.deepEqual(plain(sum), { text: want.bytes, num: '1.5', unit: want.parts[1], hot: false }, code);
    assert.deepEqual(plain(dashboard.summaryView({ total: 0, running: 0, bytesPerSec: 0, degraded: 0, live: 0, ingesting: 0, vod: 0, stopped: 0 }).throughput), { text: '—', num: '—', unit: '', hot: false }, code);
  }
  // No code cuts a formatted text at a space to find the figure and the unit.
  for (const file of ['item-view.mjs', 'dashboard.mjs', 'main.js', 'format.mjs']) {
    assert.doesNotMatch(fs.readFileSync(`${ADMIN_DIR}/js/${file}`, 'utf8'), /lastIndexOf\(' '\)|\.split\(' '\)|indexOf\(' '\)/, `${file} splits a text at a space`);
  }
});

test('the summary writes the figure and its unit as two pieces from the view, not from a text', async () => {
  const p = rowsPage();
  p.poll({ c: { config: { title: 'T' }, status: { running: true, mode: 'live', progress: { segments_per_sec: 2, bytes_per_sec: 1.5 * 1048576, bytes_stored: 1 } } } });
  const sum = p.node('any');
  assert.deepEqual(sum.children.map(c => c.textContent), ['1.5', ' MiB/秒']);
  assert.equal(sum.dataset.v, '1.5 MiB/秒');
  p.poll({ c: { config: { title: 'T' }, status: { running: false } } });
  assert.equal(sum.children.at(-1).textContent, '—', 'with nothing to count, a dash and no unit');
  assert.equal(sum.dataset.v, '—');
});

test('what belongs to a language is in its catalogue: the spacing of a cell\'s hidden name, a heading before its name, the count of the Export limits', async () => {
  const c = await loadCatalogues();
  const html = rawIndexHTML();
  // A hidden name sits directly before the figure it names: each language ends it with its own space.
  for (const key of [...html.matchAll(/class="vh" data-t="([^"]+)"/g)].map(m => m[1])) {
    for (const code of Object.keys(c)) assert.match(c[code][key], / $/, `${code} ${key} ends in a space`);
  }
  // A heading sits directly before the element that holds the name.
  const headings = [...html.matchAll(/<span data-t="(\w+Heading)"><\/span><span id="\w+Title">/g)].map(m => m[1]);
  assert.deepEqual(headings.sort(), ['deleteHeading', 'editHeading', 'exportHeading']);
  for (const key of headings) {
    assert.match(c['zh-Hant'][key], /：$/, key);
    assert.match(c.en[key], /: $/, `en ${key}`);
    assert.match(c.ja[key], /：$/, `ja ${key}`);
  }
  // The Export limits' summary counts the list under it: three items now, however many there are.
  const list = html.match(/<ul class="hint" id="exportLimitsList">([\s\S]*?)<\/ul>/)[1];
  const items = [...list.matchAll(/<li data-t="(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(items, ['exportLimit1', 'exportLimit2', 'exportLimit3']);
  const h = exportsDom();
  const listNode = h.node('exportLimitsList');
  listNode.children = items.map(() => fakeEl('li'));
  h.ctx.initExports();
  assert.equal(h.node('exportLimitsSummary').textContent, '匯出限制（3）');
  listNode.children = items.slice(0, 2).map(() => fakeEl('li'));
  h.ctx.initExports();
  assert.equal(h.node('exportLimitsSummary').textContent, '匯出限制（2）', 'it counts what the list holds');
  i18nNs.setLanguage('en');
  h.ctx.initExports();
  assert.equal(h.node('exportLimitsSummary').textContent, 'Export limits (2)');
  assert.doesNotMatch(c['zh-Hant'].exportLimitsSummary(0), /3/);
});

test('track names in English and in Japanese agree with the player\'s', async () => {
  const names = await import('./static/admin/js/track-names.mjs');
  const player = await import('./static/player/i18n.mjs');
  const { audioNames } = await import('./static/player/tracks.mjs');
  const tags = ['zh', 'zh-TW', 'zh-Hant', 'zh_HANT', 'en', 'en-US', 'ja', 'fr', 'eng', 'zho', 'jpn', 'und', 'UND', '', undefined, null, ' ', 'qaa', 'xx', 'x-nonsense', 'zz-ZZ', '123', 'xx-zz-nonsense'];
  const expect = {
    en: { zh: 'Chinese', en: 'English', ja: 'Japanese', und: 'Unknown language', '': 'Unknown language' },
    ja: { zh: '中国語', en: '英語', ja: '日本語', und: '不明な言語', '': '不明な言語' },
    'zh-Hant': { zh: '中文', en: '英文', ja: '日文', und: '未知語言', '': '未知語言' },
  };
  try {
    for (const code of ['zh-Hant', 'en', 'ja']) {
      i18nNs.setLanguage(code);
      player.setLanguage(code);
      for (const tag of tags) assert.equal(names.languageName(tag), audioNames([{ language: tag }])[0], `${code} language ${JSON.stringify(tag)}`);
      for (const [tag, name] of Object.entries(expect[code])) assert.equal(names.languageName(tag), name, `${code} ${tag}`);
    }
  } finally { player.setLanguage('zh-Hant'); }
});

test('the page looks its words up in its own catalogues, in each language, and codeText gives a table\'s text or null', () => {
  const words = { 'zh-Hant': '取消', en: 'Cancel', ja: 'キャンセル' };
  for (const code of i18nNs.LANGUAGES) {
    i18nNs.setLanguage(code);
    assert.equal(i18nNs.hasText('cancel'), true, code);
    assert.equal(i18nNs.t('cancel'), words[code]);
    assert.deepEqual(i18nNs.inEveryLanguage('cancel'), [words[code], ...i18nNs.LANGUAGES.filter(l => l !== code).map(l => words[l])], code);
  }
  i18nNs.setLanguage('zh-Hant');
  assert.equal(fmt.codeText('mode', 'live'), '直播');
  assert.equal(fmt.codeText('mode', 'brand_new'), null);
  assert.equal(fmt.codeText('mode', ''), null);
  i18nNs.setLanguage('en');
  assert.equal(fmt.codeText('mode', 'live'), 'Live');
  assert.equal(fmt.codeText('nosuchtable', 'x'), null);
});

test('Export rows and lines say each state in English and in Japanese', () => {
  const { exportRowView } = exportDrawer;
  const running = job('e3', 'running', { progress: { done_bytes: 1024, total_bytes: 4096 } });
  const failed = job('e2', 'failed', { error: { code: 'disk_full', detail: 'd' } });
  const want = {
    en: {
      queued: ['Queued', 'Estimated up to 4.9 KiB', 'Export queued'],
      running: ['Exporting', '1.0 KiB / 4.0 KiB', 'Exporting 25% · 1.0 KiB / 4.0 KiB'],
      completed: ['Completed', '4.0 KiB', 'Export completed · 4.0 KiB'],
      failed: ['Failed', '', 'Export failed: The disk is full; free up some space and export again'],
      canceled: ['Aborted', '', 'Export aborted'],
    },
    ja: {
      queued: ['待機中', '推定最大 4.9 KiB', 'エクスポート待機中'],
      running: ['エクスポート中', '1.0 KiB / 4.0 KiB', 'エクスポート中 25% · 1.0 KiB / 4.0 KiB'],
      completed: ['完了', '4.0 KiB', 'エクスポート完了 · 4.0 KiB'],
      failed: ['失敗', '', 'エクスポート失敗：ディスクがいっぱいです。容量を空けてからエクスポートし直してください'],
      canceled: ['中止済み', '', 'エクスポートを中止しました'],
    },
  };
  const jobs = { queued: job('e1', 'queued'), running, completed: job('e4', 'completed'), failed, canceled: job('e5', 'canceled') };
  for (const code of ['en', 'ja']) {
    i18nNs.setLanguage(code);
    for (const [state, j] of Object.entries(jobs)) {
      const row = exportRowView(j, false).refs;
      assert.deepEqual([row.state.text, row.size.text, fmt.exportLine(j)], want[code][state], `${code} ${state}`);
    }
  }
});

test('channels sort by name in the order of the interface language', () => {
  const { sortGroups, groupChannels } = itemViewModule;
  const titles = ['新聞台', '兒童台', '音樂台', '體育台', '電影台', 'Cherry', 'apple'];
  const order = () => {
    const data = Object.fromEntries(titles.map((t, i) => [`id${i}`, { config: { title: t }, status: { running: true, mode: 'live' } }]));
    return plain(sortGroups(groupChannels(data), data, { key: 'name', dir: 'asc' }))[0].ids.map(id => data[id].config.title);
  };
  // The three collations put these titles in three orders; none is code point order.
  const want = {
    'zh-Hant': ['兒童台', '音樂台', '新聞台', '電影台', '體育台', 'apple', 'Cherry'].sort((a, b) => a.localeCompare(b, 'zh-Hant')),
    en: ['apple', 'Cherry', '兒童台', '新聞台', '電影台', '音樂台', '體育台'],
    ja: ['apple', 'Cherry', '音樂台', '新聞台', '電影台', '兒童台', '體育台'],
  };
  for (const code of ['en', 'ja', 'zh-Hant']) {
    i18nNs.setLanguage(code);
    assert.deepEqual(order(), want[code], code);
  }
  assert.notDeepEqual(want.en, want.ja);
  assert.notDeepEqual(want.en, [...titles].sort(), 'not code point order');
});

test('what an action is called and asks, says and refuses with, in English and in Japanese', () => {
  const spec = (action, info, cleanup) => channelActions.actionSpec(action, 'ch1', info, cleanup);
  const isVOD = { is_vod: true };
  const cases = [
    ['restart', infoOf(LIVE), 'Restart', 'Restarted', 'Restart failed', '再起動', '再起動しました', '再起動失敗', 'Playback is briefly interrupted. The channel reconnects to the source.', '再生は一時的に中断されます。チャンネルはソースに再接続します。'],
    ['restart', infoOf(VOD, isVOD), 'Restart', 'Restarted', 'Restart failed', '再起動', '再起動しました', '再起動失敗', 'Playback is briefly interrupted. The channel reloads the recorded VOD.', '再生は一時的に中断されます。チャンネルは保存済みの VOD を読み込み直します。'],
    ['restart', infoOf(NOT_RUNNING), 'Start', 'Started', 'Start failed', '起動', '起動しました', '起動失敗', 'The channel starts ingesting the source, and starts by itself whenever the gateway restarts.', 'チャンネルはソースの取得を始めます。gateway の再起動後も自動で起動します。'],
    ['restart', infoOf(NOT_RUNNING, isVOD), 'Start', 'Started', 'Start failed', '起動', '起動しました', '起動失敗', 'The channel serves the recorded VOD again, and starts by itself whenever the gateway restarts.', 'チャンネルは保存済みの VOD を再び配信します。gateway の再起動後も自動で起動します。'],
  ];
  const sports = { en: 'Sports', ja: 'スポーツ' };
  for (const code of ['en', 'ja']) {
    i18nNs.setLanguage(code);
    const at = code === 'en' ? 2 : 5;
    for (const [action, info, ...rest] of cases) {
      const [label, done, failed] = rest.slice(at - 2, at + 1), body = rest[code === 'en' ? 6 : 7];
      const title = code === 'en' ? `${label} "${sports.en}"?` : `「${sports.ja}」を${label}しますか？`;
      assert.deepEqual(plain(spec(action, { ...info, config: { ...info.config, title: sports[code] } })), { ask: { title, body: [body], confirmLabel: label }, done, failed }, `${code} ${label}`);
    }
  }
  i18nNs.setLanguage('en');
  assert.deepEqual(plain(spec('stop', infoOf(LIVE))), { ask: { title: 'Stop "體育台"?', body: ['Once stopped, viewers cannot play this channel. Its settings and recorded data are kept; press "Start" to run it again later.'], confirmLabel: 'Stop' }, done: 'Stopped', failed: 'Stop failed' });
  assert.deepEqual(plain(spec('vod', infoOf({ running: true, mode: 'vod_failed' }))).ask.confirmLabel, 'Retry');
  assert.equal(spec('vod', infoOf(LIVE)).ask.confirmLabel, 'Convert to VOD');
  assert.equal(spec('restore-live', infoOf(VOD, isVOD), 'on_expire').ask.confirmLabel, 'Restore to live');
  assert.deepEqual([spec('vod', infoOf(LIVE)).done, spec('vod', infoOf(LIVE)).failed], ['VOD conversion started', 'VOD conversion failed']);
  i18nNs.setLanguage('ja');
  assert.deepEqual(plain(spec('stop', infoOf(LIVE))), { ask: { title: '「體育台」を停止しますか？', body: ['停止すると、視聴者はこのチャンネルを再生できなくなります。チャンネルの設定と保存済みのデータは残り、あとで「起動」を押すと再開できます。'], confirmLabel: '停止' }, done: '停止しました', failed: '停止失敗' });
  assert.equal(spec('vod', infoOf({ running: true, mode: 'vod_failed' })).ask.confirmLabel, '再試行');
  assert.equal(spec('vod', infoOf(LIVE)).ask.confirmLabel, 'VOD に変換');
  assert.equal(spec('restore-live', infoOf(VOD, isVOD), 'on_expire').ask.confirmLabel, 'ライブに戻す');
  assert.deepEqual([spec('vod', infoOf(LIVE)).done, spec('vod', infoOf(LIVE)).failed], ['VOD への変換を開始しました', 'VOD 変換失敗']);
});

// ── The language switch in the top bar ──────────────────────────────────────

// The switch on a page of its own: the markup of the top bar, filled by the real lang-switch.js.
function switchPage({ language, storage, href = 'http://gw.test/admin/' }) {
  const closest = function (sel) { return sel.includes('menuitemradio') && this.attrs.role === 'menuitemradio' ? this : null; };
  const nodes = { langBtn: fakeEl('button'), langMenu: fakeEl('div'), langName: fakeEl('span') };
  const document = { getElementById: id => nodes[id] || null, createElement: tag => Object.assign(fakeEl(tag), { closest }) };
  const go = [];
  const location = { href, assign: url => go.push(['assign', url]), reload: () => go.push(['reload']) };
  i18nNs.setLanguage(language);
  const ctx = harness('admin/js/lang-switch.js', { document, location, localStorage: storage, imports: { './i18n.mjs': i18nNs, '../../shared/lang.mjs': langNs } });
  ctx.initLanguageSwitch();
  const items = nodes.langMenu.children;
  const choose = item => nodes.langMenu.dispatch('click', { target: item });
  return { ...nodes, items, go, choose };
}
const memoryStorage = () => { const kept = {}; return { kept, setItem: (k, v) => { kept[k] = v; } }; };

test('the switch lists each language in its own spelling, in the order of LANGUAGES, with its lang, the current one checked, and a button that names the interface language and the current one', async () => {
  const c = await loadCatalogues();
  for (const language of ['zh-Hant', 'en', 'ja']) {
    const page = switchPage({ language, storage: memoryStorage() });
    assert.deepEqual(page.items.map(i => i.attrs.lang), [...i18nNs.LANGUAGES], language);
    assert.deepEqual(page.items.map(i => i.textContent), ['繁體中文', 'English', '日本語'], `${language}: each language in its own spelling, whatever the page speaks`);
    assert.deepEqual(page.items.map(i => i.attrs.role), ['menuitemradio', 'menuitemradio', 'menuitemradio']);
    assert.deepEqual(page.items.map(i => i.className), ['menu-item', 'menu-item', 'menu-item'], 'it reuses the row menu\'s classes');
    assert.deepEqual(page.items.map(i => i.attrs['aria-checked']), i18nNs.LANGUAGES.map(code => String(code === language)), `${language}: the current one is checked`);
    assert.equal(page.langName.textContent, c[language].languageName);
    assert.equal(page.langBtn.attrs['aria-label'], c[language].interfaceLanguageIs(c[language].languageName));
  }
  assert.equal(c['zh-Hant'].interfaceLanguageIs(c['zh-Hant'].languageName), '介面語言：繁體中文');
  assert.equal(c.en.interfaceLanguageIs(c.en.languageName), 'Interface language: English');
  assert.equal(c.ja.interfaceLanguageIs(c.ja.languageName), '表示言語：日本語');
  assert.deepEqual([c['zh-Hant'].interfaceLanguage, c.en.interfaceLanguage, c.ja.interfaceLanguage], ['介面語言', 'Interface language', '表示言語']);
  // The markup: a menu button with a name, in the top bar, just before the logout form, over a menu of the row menu's kind.
  const html = rawIndexHTML();
  const bar = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)[1];
  assert.ok(bar.indexOf('class="menu-wrap lang-switch"') > bar.indexOf('id="gwStatus"') && bar.indexOf('class="menu-wrap lang-switch"') < bar.indexOf('<form class="logout"'));
  const button = bar.match(/<button type="button" class="lang-btn"[^>]*>/)[0];
  for (const part of ['id="langBtn"', 'aria-haspopup="menu"', 'aria-expanded="false"', 'data-menu-toggle']) assert.ok(button.includes(part), part);
  assert.match(bar, /<svg[^>]*aria-hidden="true"><circle cx="12" cy="12" r="9"\/>[\s\S]*?<\/svg>\s*<span class="lang-label" id="langName"><\/span>/, 'a globe, then the name');
  assert.match(bar, /<div class="menu" role="menu" id="langMenu" data-t-aria-label="interfaceLanguage" data-menu hidden><\/div>/);
  assert.doesNotMatch(bar, /English|繁體|日本語/, 'no language name is written in the markup');
  const code = ['js/lang-switch.js', '../shared/lang.mjs'].map(f => fs.readFileSync(`${ADMIN_DIR}/${f}`, 'utf8').replace(/\/\/[^\n]*/g, '')).join('\n');
  assert.doesNotMatch(code, /English|繁體中文|日本語/, 'nor in the code');
  assert.match(fs.readFileSync(`${ADMIN_DIR}/js/lang-switch.js`, 'utf8'), /inEveryLanguage\('languageName'\)/);
});

test('languageName is each language\'s own name, never a translation: the same three names whatever the page speaks', async () => {
  const c = await loadCatalogues();
  assert.deepEqual([c['zh-Hant'].languageName, c.en.languageName, c.ja.languageName], ['繁體中文', 'English', '日本語']);
  for (const language of ['zh-Hant', 'en', 'ja']) {
    i18nNs.setLanguage(language);
    assert.equal(i18nNs.inEveryLanguage('languageName')[0], c[language].languageName, 'the language in use comes first');
    assert.deepEqual([...i18nNs.inEveryLanguage('languageName')].sort(), ['English', '日本語', '繁體中文'].sort(), language);
  }
  i18nNs.setLanguage('zh-Hant');
});

test('choosing in the switch: the same language only closes; another is stored under sluice.lang and the page loads again without ?lang=; a refused write loads ?lang=<code>', () => {
  // Another language, written.
  let storage = memoryStorage();
  let page = switchPage({ language: 'en', storage, href: 'http://gw.test/admin/?lang=en&x=1#a' });
  page.choose(page.items[2]);
  assert.deepEqual(storage.kept, { 'sluice.lang': 'ja' });
  assert.deepEqual(page.go, [['assign', 'http://gw.test/admin/?x=1#a']]);
  // The address has no ?lang= already: the same address is loaded again.
  storage = memoryStorage();
  page = switchPage({ language: 'ja', storage });
  page.choose(page.items[0]);
  assert.deepEqual(storage.kept, { 'sluice.lang': 'zh-Hant' });
  assert.deepEqual(page.go, [['reload']]);
  // The language in use: nothing is written and nothing is loaded.
  storage = memoryStorage();
  page = switchPage({ language: 'en', storage, href: 'http://gw.test/admin/?lang=en' });
  page.choose(page.items[1]);
  assert.deepEqual([storage.kept, page.go], [{}, []]);
  // A write that throws (storage blocked or full): the choice rides in the address.
  page = switchPage({ language: 'en', storage: { setItem() { throw new Error('blocked'); } }, href: 'http://gw.test/admin/?lang=en#a' });
  page.choose(page.items[2]);
  assert.deepEqual(page.go, [['assign', 'http://gw.test/admin/?lang=ja#a']]);
  // Reading the property itself can throw.
  const hostile = {};
  Object.defineProperty(hostile, 'setItem', { get() { throw new Error('blocked'); } });
  page = switchPage({ language: 'ja', storage: hostile, href: 'http://gw.test/admin/' });
  page.choose(page.items[1]);
  assert.deepEqual(page.go, [['assign', 'http://gw.test/admin/?lang=en']]);
  // Something inside the menu that is not an item does nothing.
  page = switchPage({ language: 'en', storage: memoryStorage() });
  page.langMenu.dispatch('click', { target: Object.assign(fakeEl(), { closest: () => null }) });
  assert.deepEqual(page.go, []);
  i18nNs.setLanguage('zh-Hant');
});

test('the language menu is a row-style menu: menu.js moves between and closes on its radio items too, and main.js builds it after the words are written and the menus are wired', () => {
  const menu = fs.readFileSync(`${ADMIN_DIR}/js/menu.js`, 'utf8');
  assert.equal(menu.split(`'[role="menuitem"], [role="menuitemradio"]'`).length - 1, 2, 'the arrows and the click both know a radio item');
  const main = fs.readFileSync(`${ADMIN_DIR}/js/main.js`, 'utf8');
  const at = text => { const i = main.indexOf(text); assert.ok(i >= 0, text); return i; };
  assert.match(main, /import \{ initLanguageSwitch \} from '\.\/lang-switch\.js';/);
  assert.ok(at('fillTexts(document)') < at('initLanguageSwitch();') && at('initMenus();') < at('initLanguageSwitch();'));
  const css = fs.readFileSync(`${ADMIN_DIR}/admin.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // On a phone the button is the globe alone (its name stays for a screen reader) and a touch target.
  const phone = css.match(/@media \(max-width: 760px\) \{(\n  :root \{ --row-pad: 14px; \}[\s\S]*?)\n\}\n/)[1];
  assert.match(phone, /\.lang-btn \{ width: var\(--h-touch\); height: var\(--h-touch\); padding: 0; justify-content: center; \}/);
  assert.match(phone, /\.lang-label \{ display: none; \}/);
  assert.match(css, /\.lang-btn \{\n  display: flex; align-items: center; gap: 8px; height: var\(--h-lg\); padding: 0 12px; white-space: nowrap;/);
  assert.match(css, /\.menu-item\[aria-checked="true"\]::before \{ content: "\\2713"; color: var\(--accent\); \}/);
});

test('each language sets its own font first in the stylesheet, keeping the Traditional Chinese faces as fallbacks; Japanese breaks lines strictly; the base stack is the Chinese one', () => {
  const css = fs.readFileSync(`${ADMIN_DIR}/admin.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /--font: "PingFang TC", "Noto Sans TC", system-ui, sans-serif;/, 'the Chinese page keeps its stack');
  assert.match(css, /html\[lang="ja"\] \{ --font: "Hiragino Sans", "Noto Sans JP", system-ui, "PingFang TC", "Noto Sans TC", sans-serif; line-break: strict; \}/);
  assert.match(css, /html\[lang="en"\] \{ --font: system-ui, "PingFang TC", "Noto Sans TC", sans-serif; \}/);
  assert.equal((css.match(/line-break: strict/g) || []).length, 1, 'only Japanese');
  // The page draws with the property, so a language's stack reaches the whole page.
  assert.match(css, /body \{\n  font-family: var\(--font\);/);
  // The player says the same for the same languages.
  const player = fs.readFileSync(`${__dirname}/static/player.html`, 'utf8');
  assert.ok(player.includes('font-family: "Hiragino Sans", "Noto Sans JP", system-ui, "PingFang TC", "Noto Sans TC", sans-serif;'));
  assert.ok(player.includes('font-family: system-ui, "PingFang TC", "Noto Sans TC", sans-serif;'));
});

test('a language declares the widths of the columns that differ, both layouts compose them into the columns it had, and one selector holds the other size rules of a page that is not in Chinese', () => {
  const css = fs.readFileSync(`${ADMIN_DIR}/admin.css`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const declared = text => Object.fromEntries([...text.matchAll(/(--[\w-]+): ([^;]+);/g)].map(m => [m[1], m[2]]));
  // :root declares a width for each column but the first, and the wide template beside them; the narrow template is in the 1100px block.
  const [, widthsLine, wide] = css.match(/\n  (--col-src: [^\n]*)\n  --ch-cols: ([^;\n]*);\n  --row-pad: 16px;/);
  const base = declared(widthsLine);
  assert.deepEqual(base, { '--col-src': '52px', '--col-state': '124px', '--col-rate': '88px', '--col-bw': '96px', '--col-stored': '72px', '--col-up': '100px', '--col-act': '140px' });
  const narrow = css.match(/@media \(max-width: 1100px\) \{\n(?:  [^\n]*\n)*?  :root \{ --ch-cols: ([^;\n]*); \}\n/)[1];
  assert.equal(css.match(/--ch-cols:/g).length, 2, '--ch-cols is declared in those two places');
  // en: status 156 (the tag "VOD conversion failed" and "Not running" + 1 warning), bandwidth 120 (the headline over rate
  // and bandwidth), last column 160 (Restart, Play, the chevron). ja: rate 112 ("2.0 セグメント/秒" is 106px), last column 152.
  // The two rules are looked for in the stylesheet with its @media blocks taken out.
  const outside = css.replace(/@media [^{]*\{\n[\s\S]*?\n\}\n/g, '');
  const own = {
    en: declared(outside.match(/\nhtml\[lang="en"\] \{ (--col-[^}]*)\}\n/)[1]),
    ja: declared(outside.match(/\nhtml\[lang="ja"\] \{ (--col-[^}]*)\}\n/)[1]),
    'zh-Hant': {},
  };
  assert.equal(css.match(/--col-[\w-]+:/g).length, 12, 'seven widths on :root, three for en, two for ja');
  assert.deepEqual(own.en, { '--col-state': '156px', '--col-bw': '120px', '--col-act': '160px' });
  assert.deepEqual(own.ja, { '--col-rate': '112px', '--col-act': '152px' });
  assert.doesNotMatch(css, /html\[lang="zh-Hant"\]/, 'no rule is for Chinese');
  // The columns of each language, with its widths put where the templates name them.
  const compose = (template, widths) => template.replace(/var\((--[\w-]+)\)/g, (_, name) => { assert.ok(widths[name], name); return widths[name]; });
  for (const [code, columns, columnsTo1100] of [
    ['zh-Hant', 'minmax(0, 1fr) 52px 124px 88px 96px 72px 100px 140px', 'minmax(0, 1fr) 124px 88px 96px 72px 140px'],
    ['en', 'minmax(0, 1fr) 52px 156px 88px 120px 72px 100px 160px', 'minmax(0, 1fr) 156px 88px 120px 72px 160px'],
    ['ja', 'minmax(0, 1fr) 52px 124px 112px 96px 72px 100px 152px', 'minmax(0, 1fr) 124px 112px 96px 72px 152px'],
  ]) {
    const widths = { ...base, ...own[code] };
    assert.equal(compose(wide, widths), columns, `${code} columns`);
    assert.equal(compose(narrow, widths), columnsTo1100, `${code} columns up to 1100px`);
  }
  // html[lang="…"] stands in four rules, a font and a set of widths for en and for ja; the selector html:not([lang="zh-Hant"]) in thirteen.
  assert.deepEqual([...css.matchAll(/html\[lang="(\w+)"\][^{]*\{ (--[\w-]+):/g)].map(m => `${m[1]} ${m[2]}`).sort(),
    ['en --col-state', 'en --font', 'ja --col-rate', 'ja --font']);
  assert.equal(css.match(/html\[lang=/g).length, 4);
  assert.equal(css.match(/html:not\(\[lang="zh-Hant"\]\) /g).length, 13);
  // The buttons of a dialog or drawer wrap, the track table keeps room for a track's id, a headline wraps on a phone, the bar loses its name below 380px.
  assert.ok(css.includes('html:not([lang="zh-Hant"]) .foot-actions { flex-wrap: wrap; justify-content: flex-end; }'), 'foot buttons wrap');
  assert.ok(css.includes('html:not([lang="zh-Hant"]) .foot-actions .btn { height: auto; min-height: var(--h-lg); max-width: 100%; padding-top: 6px; padding-bottom: 6px; white-space: normal; text-align: center; }'), 'a long button label wraps');
  assert.ok(css.includes('html:not([lang="zh-Hant"]) table.tracks tbody th { min-width: 12ch; }'), 'track ids');
  const phone = css.match(/@media \(max-width: 760px\) \{\n  html:not\(\[lang="zh-Hant"\]\) \.r-headline[\s\S]*?\n\}/)[0];
  assert.ok(phone.includes('  html:not([lang="zh-Hant"]) .r-headline { white-space: normal; }\n'), 'headline wraps on a phone');
  // A warning count goes under its tag, so a stopped channel's name keeps its room.
  assert.ok(phone.includes('  html:not([lang="zh-Hant"]) .r-state:has(.r-warn:not([hidden])) { flex-direction: column; align-items: flex-end; gap: 2px; }\n'), 'warning under the tag');
  assert.ok(phone.includes('  html:not([lang="zh-Hant"]) .r-state:has(.r-warn:not([hidden])) .r-warn { order: 0; }\n'), 'the tag stays first');
  // A drawer's note takes a line above its buttons, which end the line below.
  assert.ok(phone.includes('  html:not([lang="zh-Hant"]) .drawer-foot { flex-wrap: wrap; row-gap: 10px; }\n'), 'the foot wraps');
  assert.ok(phone.includes('  html:not([lang="zh-Hant"]) .drawer-foot > .hint { flex: 1 1 100%; }\n'), 'the note has a line');
  assert.ok(phone.includes('  html:not([lang="zh-Hant"]) .foot-actions { margin-left: auto; }\n'), 'the buttons end the line');
  // A closed row that needs attention: the sentence and the figures get the column the tag also spans, the button's column is only as wide as the button.
  assert.ok(phone.includes('  html:not([lang="zh-Hant"]) .ch-item[data-group="attention"]:not(.open) .ch-row { grid-template-columns: minmax(0, 1fr) auto auto; grid-template-areas: "name state state" "note note fix" "figs figs act"; }\n'), 'the attention row has three columns');
  assert.ok(phone.includes('  html:not([lang="zh-Hant"]) .ch-item[data-group="attention"]:not(.open) .r-note { grid-column: 1 / 3; }\n'), 'the sentence spans two');
  assert.ok(css.includes('@media (max-width: 380px) {\n  html:not([lang="zh-Hant"]) .brand-name { display: none; }\n}'), 'the bar below 380px');
  // The rule that lets a foot button's label wrap, html:not([lang="zh-Hant"]) .foot-actions .btn, sets min-height: var(--h-lg)
  // and outranks ".btn, .drawer .btn"; the block that holds that touch rule sets min-height: var(--h-touch) with the same selector.
  const touch = css.match(/@media \(max-width: 760px\) \{\n(?:(?!\n\}\n)[\s\S])*?\n  \.btn, \.drawer \.btn \{ min-height: var\(--h-touch\); \}\n[\s\S]*?\n\}\n/)[0];
  assert.ok(touch.includes('\n  html:not([lang="zh-Hant"]) .foot-actions .btn { min-height: var(--h-touch); }\n'), 'a foot button is --h-touch tall on a phone');
});

// Last: each UI-only name was read or present somewhere above, and is not a
// name Go has since taken, so the table cannot rot.
test('every UI_ONLY entry is used, and none is a field the Go side has', () => {
  for (const [type, entries] of Object.entries(UI_ONLY)) {
    assert.ok(names.types[type], `UI_ONLY lists ${type}, which the names file does not have`);
    for (const name of Object.keys(entries)) {
      assert.equal(name in names.types[type], false, `${type}.${name} is a field now; remove it from UI_ONLY`);
      assert.ok(uiOnlyUsed.has(`${type}.${name}`), `no test data or read uses ${type}.${name}; remove it from UI_ONLY`);
    }
  }
});
