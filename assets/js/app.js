/*
 * Swim Scorecard front end (Vue 3, no build step).
 *
 * Changes are applied on screen right away, saved on this phone, and sent to api.php in
 * order. A change stays saved on the phone until the server confirms it, so a dropped
 * connection, a reload or a closed browser never loses an entry; it is sent when the
 * connection is back. Every few seconds the open scorecard checks the server for changes
 * made by other people. sw.php keeps a copy of the app so it opens without a connection.
 *
 * When two scorers enter different results for the same place before their phones have
 * caught up with each other, the server keeps the first one and lists the others in the
 * event's "alts". The place is flagged on every phone until a scorer picks the right result.
 *
 * Anyone can follow a scorecard. Entering places needs the scorer key from the
 * scorer link (kept on this device once opened) or an organizer signed in with Google.
 */
(function () {
  'use strict';

  var Vue = window.Vue;
  var S = window.SwimScoring;
  var ICONS = window.SWIM_ICONS || {};
  var CFG = Object.assign({
    api: 'api.php',
    pollSeconds: 3,
    teams: [{ name: 'JD', color: '#C8102E' }, { name: 'Opp', color: '#F58220' }],
    limits: { individual: 3, relay: 2 }
  }, window.SWIM_CONFIG || {});

  var KEYS_KEY = 'swimScorecard.keys.v1';
  var MAX_PLACES = 12;
  var POINT_ROWS = 8;
  var DEFAULT_POINTS = { individual: [6, 4, 3, 2, 1, 0, 0, 0], relay: [8, 4, 2, 0, 0, 0, 0, 0] };
  var SWATCHES = ['#C8102E', '#F58220', '#F2B01E', '#2E7D32', '#1565C0', '#5E35B1', '#00838F', '#12263F', '#6D4C41', '#AD1457'];

  // ---------- team colors ----------
  // Each team color gets matching shades: text that is readable on white and on the navy
  // scoreboard, and the right label color (white or navy) for buttons filled with it.
  function hexToRgb(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function toHex(rgb) {
    return '#' + rgb.map(function (v) { return ('0' + Math.round(v).toString(16)).slice(-2); }).join('').toUpperCase();
  }
  function luminance(rgb) {
    var c = rgb.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function contrast(a, b) {
    var la = luminance(a), lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  function mix(rgb, target, t) { return rgb.map(function (v, i) { return v + (target[i] - v) * t; }); }
  var WHITE = [255, 255, 255], NAVY = [18, 38, 63], BLACK = [0, 0, 0];
  function palette(hex) {
    var base = hexToRgb(hex) || [200, 16, 46];
    var onText = contrast(base, WHITE) >= 4.5 || contrast(base, WHITE) >= contrast(base, NAVY) ? '#FFFFFF' : '#12263F';
    var dark = base, light = base, i;
    for (i = 0; i < 24 && contrast(dark, WHITE) < 4.5; i++) dark = mix(dark, BLACK, 0.08);
    for (i = 0; i < 24 && contrast(light, NAVY) < 4.5; i++) light = mix(light, WHITE, 0.1);
    return { base: toHex(base), on: onText, text: toHex(dark), light: toHex(light), tint: toHex(mix(base, WHITE, 0.85)) };
  }

  function clone(value) { return JSON.parse(JSON.stringify(value)); }

  function normalize(card) {
    card.events.forEach(function (ev) {
      if (!ev.splits || Array.isArray(ev.splits)) {
        var map = {};
        (ev.splits || []).forEach(function (v, i) { if (v !== null && v !== undefined) map[i] = v; });
        ev.splits = map;
      }
      // Other results entered for a place that a scorer still has to check: { place: [value, ...] }.
      var alts = {};
      if (ev.alts && typeof ev.alts === 'object') {
        Object.keys(ev.alts).forEach(function (slot) {
          var list = Array.isArray(ev.alts[slot]) ? ev.alts[slot].filter(function (v) { return v && v !== ev.places[slot]; }) : [];
          if (list.length && Number(slot) < ev.places.length) alts[slot] = list;
        });
      }
      ev.alts = alts;
    });
    return card;
  }

  function newEvent(id, name, relay) {
    var places = [];
    for (var i = 0; i < (relay ? 4 : 6); i++) places.push('');
    return { id: id, name: name, relay: relay, places: places, splits: {}, alts: {} };
  }

  /**
   * Same rules as Scorecard::applyChange on the server, for instant feedback. This phone's own
   * entry shows as the result right away. If another scorer entered something different in
   * the meantime, the server's answer flags the place when it arrives.
   */
  function applyLocal(card, change) {
    var ev = change.event ? card.events.find(function (e) { return e.id === change.event; }) : null;
    switch (change.op) {
      case 'set':
        if (ev && change.slot === ev.places.length && ev.places.length < MAX_PLACES) ev.places.push('');
        if (ev && change.slot < ev.places.length) {
          ev.places[change.slot] = change.value;
          if (ev.alts) delete ev.alts[change.slot];
        }
        break;
      case 'split':
        if (ev) {
          var splits = Object.assign({}, ev.splits);
          if (change.home === null) delete splits[change.slot]; else splits[change.slot] = change.home;
          ev.splits = splits;
        }
        break;
      case 'slots':
        if (ev) {
          while (ev.places.length < change.count) ev.places.push('');
          if (ev.places.length > change.count) ev.places.length = change.count;
        }
        break;
      case 'clear':
        if (ev) { ev.places = ev.places.map(function () { return ''; }); ev.splits = {}; ev.alts = {}; }
        break;
      case 'rename':
        card.name = change.name;
        break;
      case 'points':
        card.points = { individual: change.individual.slice(), relay: change.relay.slice() };
        break;
      case 'teams':
        card.teams = change.teams.map(function (t) { return { name: t.name, color: t.color }; });
        break;
      case 'limits':
        card.limits = { individual: change.individual, relay: change.relay };
        break;
      case 'events':
        var byId = {};
        card.events.forEach(function (e) { byId[e.id] = e; });
        card.events = change.events.map(function (item) {
          var existing = byId[item.id];
          if (existing) return Object.assign({}, existing, { name: item.name, relay: item.relay });
          return newEvent(item.id, item.name, item.relay);
        });
        break;
    }
    return card;
  }

  // ---------- talking to the server ----------
  // Every request gives up after a few seconds. A connection that swallows requests without
  // failing them (a phone VPN switching on, weak Wi-Fi at the pool) would otherwise leave the
  // app waiting forever. An answer that isn't from this app, such as a Wi-Fi sign-in page,
  // counts as no connection.
  var network = { onChange: null };
  function reportNetwork(ok) { if (network.onChange) network.onChange(ok); }
  function apiError(message, status) { var e = new Error(message); e.status = status; return e; }
  function offlineError() { var e = new Error('No connection'); e.offline = true; return e; }

  function request(action, options) {
    options = options || {};
    var params = new URLSearchParams({ action: action });
    if (options.id) params.set('id', options.id);
    if (options.version !== undefined && options.version !== null) params.set('v', String(options.version));
    var headers = {};
    var key = options.id ? keyFor(options.id) : '';
    if (key) headers['X-Edit-Key'] = key;
    var post = options.body !== undefined;
    if (post) { headers['Content-Type'] = 'application/json'; headers['X-Swim'] = '1'; }
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, options.timeout || 12000) : null;
    return fetch(CFG.api + '?' + params.toString(), {
      method: post ? 'POST' : 'GET',
      headers: headers,
      body: post ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      return res.text().then(function (text) {
        var data;
        try { data = JSON.parse(text); } catch (e) { data = undefined; }
        var fromApp = data !== null && typeof data === 'object' && !Array.isArray(data);
        if (res.ok && fromApp) { reportNetwork(true); return data; }
        if (!res.ok && fromApp && typeof data.error === 'string') { reportNetwork(true); throw apiError(data.error, res.status); }
        if (res.status >= 500) throw apiError('The server had a problem (error ' + res.status + ').', res.status);
        throw offlineError();
      });
    }).then(function (data) {
      if (timer) clearTimeout(timer);
      return data;
    }, function (err) {
      if (timer) clearTimeout(timer);
      if (!err || !err.status) err = offlineError();
      if (err.offline) reportNetwork(false);
      throw err;
    });
  }

  // ---------- saving on this phone ----------
  // Unsent changes and the last copy of each scorecard are written to localStorage right away
  // and to IndexedDB, which also survives the browser being force-quit. Reads take whichever
  // copy has more, so a change written to either one is never lost.
  var STORE_PREFIX = 'swimScorecard.v2.';
  var Local = {
    get: function (key) {
      try { var raw = localStorage.getItem(STORE_PREFIX + key); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
    },
    set: function (key, value) {
      try { localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value)); return true; } catch (e) { return false; }
    },
    remove: function (key) {
      try { localStorage.removeItem(STORE_PREFIX + key); } catch (e) { /* storage blocked */ }
    },
    keys: function (prefix) {
      var out = [];
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf(STORE_PREFIX + prefix) === 0) out.push(k.slice(STORE_PREFIX.length));
        }
      } catch (e) { /* storage blocked */ }
      return out;
    }
  };
  var Idb = (function () {
    var opened = null;
    function open() {
      if (opened) return opened;
      opened = new Promise(function (resolve) {
        try {
          var req = indexedDB.open('swim-scorecard', 1);
          req.onupgradeneeded = function () { req.result.createObjectStore('kv'); };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { resolve(null); };
          req.onblocked = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
      return opened;
    }
    function run(mode, work) {
      return open().then(function (db) {
        if (!db) return null;
        return new Promise(function (resolve) {
          try {
            var tx = db.transaction('kv', mode);
            var req = work(tx.objectStore('kv'));
            tx.oncomplete = function () { resolve(req ? req.result : true); };
            tx.onerror = tx.onabort = function () { resolve(null); };
          } catch (e) { resolve(null); }
        });
      });
    }
    return {
      get: function (key) { return run('readonly', function (st) { return st.get(key); }); },
      set: function (key, value) { return run('readwrite', function (st) { st.put(value, key); return null; }); },
      remove: function (key) { return run('readwrite', function (st) { st.delete(key); return null; }); },
      keys: function () { return run('readonly', function (st) { return st.getAllKeys ? st.getAllKeys() : null; }); }
    };
  })();

  function newCid() {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += chars[bytes[i] % chars.length];
    return out;
  }

  /** Joins two copies of a scorecard's unsent changes, oldest first, leaving out confirmed ones. */
  function mergeItems(a, b, done) {
    var seen = {};
    var list = [];
    [a, b].forEach(function (items) {
      (Array.isArray(items) ? items : []).forEach(function (item) {
        if (!item || typeof item.cid !== 'string' || !item.change || seen[item.cid] || (done && done[item.cid])) return;
        seen[item.cid] = true;
        list.push(item);
      });
    });
    return list.sort(function (x, y) { return (x.at || 0) - (y.at || 0); });
  }

  var CARD_COPIES = 25;
  function saveCardCopy(c) {
    if (!c || !c.id) return;
    var value = { savedAt: Date.now(), card: clone(c) };
    Local.set('card:' + c.id, value);
    Idb.set('card:' + c.id, value);
    var index = Local.get('cards');
    index = [{ id: c.id, at: value.savedAt }].concat((Array.isArray(index) ? index : []).filter(function (e) { return e && e.id !== c.id; }));
    index.slice(CARD_COPIES).forEach(function (e) { Local.remove('card:' + e.id); Idb.remove('card:' + e.id); });
    Local.set('cards', index.slice(0, CARD_COPIES));
  }
  function newest(copies, valid) {
    return copies.filter(valid).sort(function (x, y) { return (y.savedAt || 0) - (x.savedAt || 0); })[0] || null;
  }
  function readCardCopy(id) {
    var local = Local.get('card:' + id);
    return Idb.get('card:' + id).then(function (idb) {
      return newest([local, idb], function (v) { return v && v.card && v.card.id === id && Array.isArray(v.card.events); });
    });
  }
  function saveListCopy(cards) {
    var value = { savedAt: Date.now(), cards: cards };
    Local.set('list', value);
    Idb.set('list', value);
  }
  /** Scorecards this phone has a saved copy of, for the start screen when there's no connection. */
  function phoneCardList() {
    var index = Local.get('cards');
    return (Array.isArray(index) ? index : []).map(function (e) {
      var copy = e && Local.get('card:' + e.id);
      if (!copy || !copy.card || !copy.card.id) return null;
      return { id: copy.card.id, name: copy.card.name, updated: copy.card.updated || Math.floor((copy.savedAt || 0) / 1000), locked: !!copy.card.locked };
    }).filter(Boolean);
  }
  function readListCopy() {
    var local = Local.get('list');
    return Idb.get('list').then(function (idb) {
      return newest([local, idb], function (v) { return v && Array.isArray(v.cards); });
    });
  }

  /** Scorer keys this device has been given, by scorecard id. */
  function loadKeys() {
    try {
      var map = JSON.parse(localStorage.getItem(KEYS_KEY) || '{}');
      return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
    } catch (e) { return {}; }
  }
  var scorerKeys = loadKeys();
  function keyFor(id) { return typeof scorerKeys[id] === 'string' ? scorerKeys[id] : ''; }
  function rememberKey(id, key) {
    if (!/^[A-Za-z0-9]{12}$/.test(id) || !/^[A-Za-z0-9]{8,64}$/.test(key || '') || scorerKeys[id] === key) return;
    scorerKeys[id] = key;
    try { localStorage.setItem(KEYS_KEY, JSON.stringify(scorerKeys)); } catch (e) { /* private mode */ }
  }
  function forgetKey(id) {
    if (!(id in scorerKeys)) return;
    delete scorerKeys[id];
    try { localStorage.setItem(KEYS_KEY, JSON.stringify(scorerKeys)); } catch (e) { /* private mode */ }
  }

  function idFromUrl() {
    var params = new URLSearchParams(location.search);
    var id = params.get('s');
    if (id && /^[A-Za-z0-9]{12}$/.test(id)) {
      var key = params.get('k');
      if (key) rememberKey(id, key);
      return id;
    }
    return id ? 'invalid' : null;
  }

  var SIGN_IN_MESSAGES = {
    ok: 'Signed in',
    denied: 'That Google account can’t start scorecards',
    cancelled: 'Sign-in was cancelled',
    expired: 'Sign-in took too long. Try again.',
    setup: 'Google sign-in isn’t set up on this server yet',
    error: 'Google sign-in didn’t work. Try again.'
  };

  var app = Vue.createApp({
    setup: function () {
      var ref = Vue.ref, reactive = Vue.reactive, computed = Vue.computed, nextTick = Vue.nextTick;

      var view = ref('loading');
      var card = ref(null);
      var version = 0;
      var pendingId = ref(null);
      var loadError = ref('');

      var newName = ref('');
      var creating = ref(false);
      var startError = ref('');
      var nameInput = ref(null);
      var session = reactive({ loaded: false, failed: false, signedIn: false, email: '', canCreate: false, googleReady: false });
      var cardList = ref([]);
      var listLoaded = ref(false);
      var listError = ref('');

      var openId = ref(null);
      var board = ref(null);
      var boardVisible = ref(true);
      var ticked = ref(false);

      var sheet = ref(null);
      var settingsTab = ref('events');
      var draftName = ref('');
      var draftEvents = ref([]);
      var draftPoints = reactive({ individual: [], relay: [] });
      var formError = ref('');
      var clearTarget = ref(null);
      var copied = ref('');
      var toast = ref('');
      var toastTimer = null;

      var canEdit = computed(function () { return !!(card.value && card.value.canEdit); });
      var serverCopy = null;              // the open scorecard as the server last sent it
      var phoneCopyAt = ref(0);           // when the copy on screen was saved, if it came from the phone
      var lastSeenAt = ref(0);            // when the server last confirmed the open scorecard
      var listFromPhone = ref(0);         // when the scorecard list on screen was saved, if offline

      // ---------- unsent changes ----------
      // Each scorecard has a box of changes made on this phone that the server hasn't confirmed.
      // The box is saved on the phone after every change, sent in order, and emptied only as the
      // server confirms each change. Boxes keep sending even after leaving the scorecard.
      var boxes = reactive({});
      var net = reactive({ online: navigator.onLine !== false });
      var lastAt = 0;
      network.onChange = function (ok) {
        var was = net.online;
        net.online = ok;
        if (ok && !was) Object.keys(boxes).forEach(function (id) { pump(id, true); });
      };

      function boxFor(id) {
        if (!boxes[id]) boxes[id] = { items: [], done: {}, sending: false, status: 'idle', paused: '', message: '', retryMs: 0, timer: null };
        return boxes[id];
      }
      function unsentCount(id) { return boxes[id] ? boxes[id].items.length : 0; }

      /** Saves the box, merged with what's saved already in case another tab on this phone added changes. */
      function persistBox(id) {
        var box = boxFor(id);
        var saved = Local.get('outbox:' + id);
        box.items = mergeItems(box.items, saved && saved.items, box.done);
        var value = clone({ items: box.items });
        if (value.items.length) {
          Local.set('outbox:' + id, value);
          Idb.set('outbox:' + id, value);
        } else {
          Local.remove('outbox:' + id);
          Idb.remove('outbox:' + id);
        }
      }
      function loadBox(id) {
        return Idb.get('outbox:' + id).then(function (fromIdb) {
          var box = boxFor(id);
          var fromLocal = Local.get('outbox:' + id);
          var before = box.items.length;
          box.items = mergeItems(box.items, mergeItems(fromLocal && fromLocal.items, fromIdb && fromIdb.items, box.done), box.done);
          if (box.items.length !== before && card.value && card.value.id === id) rebuildCard();
          return box;
        });
      }
      function loadAllBoxes() {
        var ids = {};
        Local.keys('outbox:').forEach(function (k) { ids[k.slice(7)] = true; });
        return Idb.keys().then(function (keys) {
          (keys || []).forEach(function (k) { if (String(k).indexOf('outbox:') === 0) ids[String(k).slice(7)] = true; });
          return Promise.all(Object.keys(ids).filter(function (id) { return /^[A-Za-z0-9]{12}$/.test(id); }).map(loadBox));
        });
      }
      function markDone(id, cids) {
        var box = boxFor(id);
        cids.forEach(function (cid) { box.done[cid] = true; });
        box.items = box.items.filter(function (i) { return !box.done[i.cid]; });
        persistBox(id);
      }

      /** Sends the oldest unsent changes. "now" skips a scheduled retry wait. */
      function pump(id, now) {
        var box = boxes[id];
        if (!box || box.sending || box.paused || !box.items.length) return;
        if (box.timer) {
          if (!now) return;
          clearTimeout(box.timer);
          box.timer = null;
        }
        var batch = clone(box.items.slice(0, 50));
        box.sending = true;
        request('change', {
          id: id,
          timeout: 15000,
          body: { changes: batch.map(function (i) { return Object.assign({ cid: i.cid }, i.change); }) }
        }).then(function (res) {
          box.sending = false;
          box.retryMs = 0;
          box.status = 'idle';
          box.message = '';
          // Every change in the batch is settled: applied, applied before, or refused with a reason.
          markDone(id, batch.map(function (i) { return i.cid; }));
          var skipped = res.results && Array.isArray(res.results.skipped) ? res.results.skipped : [];
          var conflicts = res.results && Array.isArray(res.results.conflicts) ? res.results.conflicts : [];
          if (skipped.length) {
            showToast((skipped.length === 1 ? 'One change wasn’t saved: ' : skipped.length + ' changes weren’t saved: ') + skipped[0].error);
          } else if (conflicts.length && card.value && card.value.id === id) {
            showToast('Another scorer entered a different result. Check the flagged places.', 5000);
          }
          delete res.results;
          if (card.value && card.value.id === id) adopt(res, true); else saveCardCopy(res);
          pump(id);
        }).catch(function (err) {
          box.sending = false;
          sendFailed(id, box, err);
        });
      }

      function sendFailed(id, box, err) {
        if (err.offline || err.status >= 500) {
          // No connection, or the server had a problem: keep everything and try again.
          box.status = err.offline ? 'offline' : 'error';
          box.message = err.offline ? '' : err.message;
          box.retryMs = Math.min(box.retryMs ? box.retryMs * 2 : 2000, err.offline ? 15000 : 30000);
          box.timer = setTimeout(function () { box.timer = null; pump(id); }, box.retryMs);
          return;
        }
        if (err.status === 404) {
          // The scorecard was deleted from the server, so there is nothing to save these to.
          discardBox(id);
          if (card.value && card.value.id === id) { view.value = 'missing'; loadError.value = err.message; }
          return;
        }
        // Refused for a reason only a person can fix. Keep the changes until someone decides.
        box.status = 'paused';
        box.paused = err.status === 423 ? 'locked' : (err.status === 403 ? 'forbidden' : 'refused');
        box.message = err.message;
        if (err.status === 403) forgetKey(id);
        if (card.value && card.value.id === id) refresh();
      }

      function retryBox(id) {
        var box = boxFor(id);
        box.paused = '';
        box.status = 'idle';
        box.retryMs = 0;
        pump(id, true);
        if (view.value === 'card') poll();
      }
      function discardBox(id) {
        var box = boxFor(id);
        markDone(id, box.items.map(function (i) { return i.cid; }));
        box.paused = '';
        box.status = 'idle';
        if (card.value && card.value.id === id) rebuildCard();
      }
      var discardTarget = ref(null);
      function askDiscard() {
        if (!card.value) return;
        discardTarget.value = card.value.id;
        sheet.value = 'discard';
      }
      function confirmDiscard() {
        if (discardTarget.value) discardBox(discardTarget.value);
        closeSheet();
        showToast('Unsent entries discarded');
      }

      /** Tries to get changes to the server before the page is hidden or closed. Repeats are ignored by the server. */
      function sendBeforeLeaving() {
        Object.keys(boxes).forEach(function (id) {
          var box = boxes[id];
          if (!box.items.length || box.paused) return;
          var batch = clone(box.items.slice(0, 50));
          var headers = { 'Content-Type': 'application/json', 'X-Swim': '1' };
          if (keyFor(id)) headers['X-Edit-Key'] = keyFor(id);
          try {
            fetch(CFG.api + '?action=change&id=' + encodeURIComponent(id), {
              method: 'POST',
              keepalive: true,
              credentials: 'same-origin',
              headers: headers,
              body: JSON.stringify({ changes: batch.map(function (i) { return Object.assign({ cid: i.cid }, i.change); }) })
            }).catch(function () { /* sent again on the next visit */ });
          } catch (e) { /* keepalive not supported */ }
        });
      }

      // ---------- teams ----------
      var teams = computed(function () {
        var list = card.value && Array.isArray(card.value.teams) && card.value.teams.length === 2 ? card.value.teams : CFG.teams;
        return list.map(function (t, i) {
          return { name: (t && t.name) || CFG.teams[i].name, color: (t && t.color) || CFG.teams[i].color };
        });
      });
      function teamName(i) { return teams.value[i].name; }
      function teamOf(value) { return value === 'H' ? teamName(0) : teamName(1); }
      var teamStyle = computed(function () {
        var style = {};
        teams.value.forEach(function (t, i) {
          var pal = palette(t.color), n = i + 1;
          style['--t' + n] = pal.base;
          style['--t' + n + '-on'] = pal.on;
          style['--t' + n + '-text'] = pal.text;
          style['--t' + n + '-light'] = pal.light;
          style['--t' + n + '-tint'] = pal.tint;
        });
        return style;
      });
      var options = computed(function () {
        return [
          { value: 'H', label: teamName(0) },
          { value: 'A', label: teamName(1) },
          { value: 'T', label: 'Tie' },
          { value: 'DQ', label: 'DQ' }
        ];
      });
      function limitsOf(c) { return c && c.limits ? c.limits : CFG.limits; }
      var pollTimer = null;
      var observer = null;

      // ---------- scoring ----------
      var scores = computed(function () {
        var out = {};
        if (!card.value) return out;
        card.value.events.forEach(function (ev) { out[ev.id] = S.scoreEvent(ev, card.value.points, limitsOf(card.value)); });
        return out;
      });

      var totals = computed(function () {
        var home = 0, away = 0, scored = 0;
        if (card.value) {
          card.value.events.forEach(function (ev) {
            var s = scores.value[ev.id];
            home += s.home; away += s.away;
            if (s.finishers > 0) scored++;
          });
        }
        return { home: home, away: away, scored: scored };
      });

      var leader = computed(function () {
        var t = totals.value;
        if (t.home + t.away === 0) return 'No places entered yet';
        var diff = t.home - t.away;
        if (Math.abs(diff) < 0.005) return 'Tied';
        return (diff > 0 ? teamName(0) : teamName(1)) + ' leads by ' + S.fmt(Math.abs(diff));
      });

      var homeShare = computed(function () {
        var t = totals.value, sum = t.home + t.away;
        return sum ? (t.home / sum) * 100 : 50;
      });

      function shownIssues(ev) {
        return scores.value[ev.id].issues.filter(function (i) { return i.type !== 'over' || i.matters; });
      }
      /** The warning triangle is only for things a scorer has to fix: a lone Tie, a tie that needs a choice, or a flagged place. */
      function needsAttention(ev) {
        if (!canEdit.value) return false;
        return hasFlag(ev) || shownIssues(ev).some(function (i) { return i.type === 'lone' || i.type === 'split'; });
      }

      // ---------- places where scorers entered different results ----------
      function altsAt(ev, slot) {
        var list = ev.alts && ev.alts[slot];
        return Array.isArray(list) ? list : [];
      }
      function isFlagged(ev, slot) { return altsAt(ev, slot).length > 0; }
      function hasFlag(ev) { return ev.places.some(function (v, slot) { return isFlagged(ev, slot); }); }
      function isAlt(ev, slot, value) { return altsAt(ev, slot).indexOf(value) >= 0; }
      function valueLabel(value) {
        return { H: teamName(0), A: teamName(1), T: 'Tie', DQ: 'DQ' }[value] || 'Empty';
      }
      /** The results to choose from: the one that counts now, then the others. */
      function flagChoices(ev, slot) {
        return [ev.places[slot]].concat(altsAt(ev, slot)).filter(Boolean).map(function (v) { return { value: v, label: valueLabel(v) }; });
      }
      function flagText(ev, slot) {
        var labels = flagChoices(ev, slot).map(function (c) { return c.label; });
        var list = labels.length > 2 ? labels.slice(0, -1).join(', ') + ' and ' + labels[labels.length - 1] : labels.join(' and ');
        return 'Scorers entered ' + list + '. ' + valueLabel(ev.places[slot]) + ' counts ' +
          (canEdit.value ? 'for now. Which is right?' : 'until a scorer checks it.');
      }
      var flagged = computed(function () {
        var list = [];
        if (card.value) {
          card.value.events.forEach(function (ev) {
            ev.places.forEach(function (v, slot) { if (isFlagged(ev, slot)) list.push({ event: ev.id, slot: slot }); });
          });
        }
        return list;
      });
      var flagNotice = computed(function () {
        var n = flagged.value.length;
        if (!n) return null;
        return {
          title: 'Scorers entered different results for ' + (n === 1 ? '1 place' : n + ' places') + '.',
          text: canEdit.value ? (n === 1 ? 'Pick the right one.' : 'Pick the right one for each.')
            : 'The score may change when a scorer checks ' + (n === 1 ? 'it' : 'them') + '.'
        };
      });
      function showFlagged() {
        var first = flagged.value[0];
        if (!first) return;
        openId.value = first.event;
        scrollToEvent(first.event);
      }
      function slotInfo(ev, slot) { return scores.value[ev.id].slots[slot]; }
      function movedTo(ev, slot) {
        var info = slotInfo(ev, slot);
        if (!info || info.place === null || info.value === 'T' || info.over) return 0;
        return info.place !== slot + 1 ? info.place : 0;
      }
      function isOver(ev, slot) { var info = slotInfo(ev, slot); return !!(info && info.over); }
      function rowNote(ev, slot) {
        var info = slotInfo(ev, slot);
        if (!info) return '';
        if (info.value === 'DQ') return 'no place';
        if (info.over) return 'no points';
        var moved = movedTo(ev, slot);
        return moved ? 'scores ' + S.ordinal(moved) : '';
      }
      function rowPoints(ev, slot) {
        var info = slotInfo(ev, slot);
        if (!info) return '';
        if (info.value === 'DQ') return 'DQ';
        if (info.over) return '0';
        if (info.value === 'T') return info.lone ? '?' : S.fmt(info.points);
        if (info.value === 'H' || info.value === 'A') return '+' + S.fmt(info.points);
        return '';
      }
      function pointsClass(ev, slot) {
        var info = slotInfo(ev, slot);
        if (!info) return '';
        if (info.over) return 'text-dq';
        return { H: 't1-text', A: 't2-text', T: 'text-ink', DQ: 'text-dq' }[info.value] || '';
      }
      function chipClass(ev, slot) {
        var v = ev.places[slot];
        if (isOver(ev, slot)) return 'chip-over';
        return 'chip-' + (v || 'none');
      }
      /** The places to show: the saved ones, plus one more when a scoring place is still open. */
      function displayPlaces(ev) {
        var s = scores.value[ev.id];
        var last = ev.places[ev.places.length - 1];
        if (canEdit.value && last && ev.places.length < MAX_PLACES && s.placesScored < s.scoringPlaces) {
          return ev.places.concat(['']);
        }
        return ev.places;
      }
      function tiesEndingAt(ev, slot) {
        return scores.value[ev.id].groups.filter(function (g) { return g.end === slot; });
      }
      function splitOptions(size) {
        var list = [];
        for (var h = size; h >= 0; h--) list.push(h);
        if (size === 2) return [1, 2, 0];
        return list;
      }
      function splitLabel(h, size) {
        var a = teamName(0), b = teamName(1);
        if (size === 2) return h === 1 ? a + ' and ' + b : (h === 2 ? 'Both ' + a : 'Both ' + b);
        if (h === size) return 'All ' + a;
        if (h === 0) return 'All ' + b;
        return h + ' ' + a + ', ' + (size - h) + ' ' + b;
      }
      function issueText(issue) {
        if (issue.type === 'lone') return S.ordinal(issue.slot + 1) + ' is marked Tie. Pick Tie on each tied place, like 4th and 5th for a tie for 4th.';
        if (issue.type === 'split') return 'Pick how many ' + teamName(0) + ' swimmers tied for ' + S.ordinal(issue.place) + '. Their points aren’t counted until you do.';
        if (issue.type === 'gap') return S.ordinal(issue.slot + 1) + ' is empty, so the places below it move up.';
        if (issue.type === 'over') {
          return S.ordinal(issue.slot + 1) + ' is ' + teamOf(issue.team) + '’s ' + S.ordinal(issue.nth) + ' finisher. Only ' + issue.cap +
            ' per team can score, so this place gets no points and everyone behind moves up. If that’s a mistake, change it.';
        }
        if (issue.type === 'tieOver') {
          var who = issue.overHome ? teamName(0) : teamName(1);
          return 'The tie for ' + S.ordinal(issue.place) + ' includes more ' + who + ' swimmers than can score (' + issue.cap + ' per team), so only the ones who can score share the points.';
        }
        return '';
      }
      function shortField(ev) {
        var s = scores.value[ev.id];
        if (s.finishers === 0 || s.placesScored >= s.scoringPlaces) return '';
        var shown = displayPlaces(ev);
        var next = -1;
        for (var i = shown.length - 1; i >= 0 && shown[i] === ''; i--) next = i;
        if ((s.dqs || s.overLimit) && next >= 0) {
          return 'Swimmers behind a DQ or a non-scoring swimmer move up, so ' + (s.scoringPlaces - s.placesScored) +
            (s.scoringPlaces - s.placesScored === 1 ? ' scoring place is' : ' scoring places are') + ' still open. Pick who finished ' + S.ordinal(next + 1) + '.';
        }
        return s.placesScored + ' of ' + s.scoringPlaces + ' scoring places filled. Places nobody fills don’t score.';
      }

      // ---------- connection status ----------
      var openBox = computed(function () { return card.value ? boxes[card.value.id] || null : null; });
      var syncLabel = computed(function () {
        var c = card.value;
        if (!c) return '';
        var box = openBox.value, n = box ? box.items.length : 0;
        if (n && box.paused) return n + ' not saved';
        if (n && (box.status === 'offline' || !net.online)) return 'Offline · ' + n + ' unsent';
        if (n && box.status === 'error') return 'Server problem · ' + n + ' unsent';
        if (n) return 'Saving';
        if (c.locked) return 'Locked';
        if (!net.online || phoneCopyAt.value) return 'Offline';
        if (!canEdit.value) return 'Live, view only';
        return 'Saved';
      });
      var syncDot = computed(function () {
        var c = card.value, box = openBox.value, n = box ? box.items.length : 0;
        if (n && (box.paused || box.status === 'error')) return 'bg-[#FF7A6E]';
        if (n && (box.status === 'offline' || !net.online)) return 'bg-white/50';
        if (n) return 'bg-away';
        if ((c && c.locked) || !net.online || phoneCopyAt.value) return 'bg-white/50';
        return 'bg-[#4ADE80]';
      });

      /** The banner for entries that are saved on this phone but not on the server yet. */
      var outboxNotice = computed(function () {
        var box = openBox.value;
        if (!box || !box.items.length) return null;
        var n = box.items.length;
        var entries = n === 1 ? '1 entry is' : n + ' entries are';
        var them = n === 1 ? 'it' : 'them';
        if (box.paused === 'locked') {
          return { title: (n === 1 ? '1 entry' : n + ' entries') + ' not saved', discard: true,
            text: 'The scorecard was locked before ' + (n === 1 ? 'this entry' : 'these entries') + ' from this phone reached the server. ' +
              (n === 1 ? 'It’s' : 'They’re') + ' kept on this phone and will be sent if the organizer unlocks the scorecard.' };
        }
        if (box.paused === 'forbidden') {
          return { title: (n === 1 ? '1 entry' : n + ' entries') + ' not saved', retry: true, discard: true,
            text: 'This phone can’t change this scorecard anymore. Open the scorer link again and tap Try again to send ' + them + '.' };
        }
        if (box.paused) {
          return { title: (n === 1 ? '1 entry' : n + ' entries') + ' not saved', retry: true, discard: true, text: box.message };
        }
        if (box.status === 'offline' || !net.online) {
          return { title: 'No connection', retry: true,
            text: entries + ' saved on this phone and will be sent automatically when the connection is back. It’s safe to reload or close this page.' };
        }
        if (box.status === 'error') {
          return { title: 'Not saved on the server yet', retry: true,
            text: entries + ' saved on this phone. ' + (box.message ? box.message + ' ' : '') + 'Trying again automatically.' };
        }
        return null;
      });
      /** Shown when nothing is waiting to be sent but the score on screen may be out of date. */
      var offlineNote = computed(function () {
        if (!card.value || outboxNotice.value || (net.online && !phoneCopyAt.value)) return '';
        var at = lastSeenAt.value || phoneCopyAt.value;
        var note = 'No connection. Showing the score as of ' + timeOf(at) + '.';
        return canEdit.value ? note + ' Places you enter are saved on this phone and sent when the connection is back.' : note;
      });

      // ---------- keeping the open scorecard current ----------
      function rebuildCard() {
        if (!serverCopy) return;
        var local = clone(serverCopy);
        boxFor(local.id).items.forEach(function (i) { applyLocal(local, i.change); });
        card.value = local;
      }

      /** Takes a scorecard from the server and puts this phone's unsent changes back on top. */
      function adopt(serverCard, checkVersion) {
        if (checkVersion && serverCard.version < version) return;
        normalize(serverCard);
        version = serverCard.version;
        if (serverCard.editKey) rememberKey(serverCard.id, serverCard.editKey);
        serverCopy = clone(serverCard);
        saveCardCopy(serverCard);
        phoneCopyAt.value = 0;
        lastSeenAt.value = Date.now();
        var box = boxFor(serverCard.id);
        if (box.paused === 'locked' && !serverCard.locked) {
          box.paused = '';
          box.status = 'idle';
          pump(serverCard.id, true);
        }
        rebuildCard();
      }

      function versionTag() {
        var c = card.value || {};
        return version + (c.isScorer ? 'e' : 'v') + (c.canLock ? 'c' : '');
      }

      function queueChange(change) {
        if (!card.value) return;
        if (!canEdit.value) { showToast(card.value.locked ? 'This scorecard is locked' : 'This scorecard is view-only for you'); return; }
        var id = card.value.id;
        var box = boxFor(id);
        lastAt = Math.max(Date.now(), lastAt + 1);
        box.items.push({ cid: newCid(), change: clone(change), at: lastAt });
        persistBox(id);
        applyLocal(card.value, change);
        pump(id);
      }

      function refresh() {
        if (!card.value) return Promise.resolve();
        var id = card.value.id;
        return request('get', { id: id }).then(function (c) {
          if (card.value && card.value.id === id) adopt(c, true);
        }).catch(function () { /* the next poll will try again */ });
      }

      function schedulePoll() {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(poll, CFG.pollSeconds * 1000);
      }

      function poll() {
        clearTimeout(pollTimer);
        if (view.value !== 'card' || !card.value || document.hidden) {
          schedulePoll();
          return;
        }
        var id = card.value.id;
        request('get', { id: id, version: versionTag(), timeout: 10000 }).then(function (res) {
          if (!card.value || card.value.id !== id) return;
          if (!res.unchanged) {
            adopt(res, true);
          } else {
            phoneCopyAt.value = 0;
            lastSeenAt.value = Date.now();
          }
        }).catch(function (err) {
          if (err.status === 404 && card.value && card.value.id === id) {
            view.value = 'missing';
            loadError.value = err.message;
          }
        }).then(schedulePoll);
      }

      // ---------- sign-in and the scorecard list ----------
      function loadSession() {
        return request('session').then(function (s) {
          session.loaded = true;
          session.failed = false;
          session.signedIn = !!s.signedIn;
          session.email = s.email || '';
          session.canCreate = !!s.canCreate;
          session.googleReady = !!s.googleReady;
        }).catch(function () { session.loaded = true; session.failed = true; });
      }
      function loadList() {
        listError.value = '';
        return request('list').then(function (res) {
          cardList.value = Array.isArray(res.cards) ? res.cards : [];
          listLoaded.value = true;
          listFromPhone.value = 0;
          saveListCopy(cardList.value);
          if (session.failed) loadSession();
        }).catch(function (err) {
          return readListCopy().then(function (copy) {
            listLoaded.value = true;
            if (err.status) { listError.value = err.message; return; }
            // No connection: show the last list plus every scorecard saved on this phone.
            var list = copy ? copy.cards.slice() : [];
            var known = {};
            list.forEach(function (c) { known[c.id] = true; });
            phoneCardList().forEach(function (c) { if (!known[c.id]) { known[c.id] = true; list.push(c); } });
            if (!list.length) { listError.value = 'The scorecards couldn’t be loaded. Check your connection.'; return; }
            list.sort(function (a, b) { return (b.updated || 0) - (a.updated || 0); });
            cardList.value = list;
            listFromPhone.value = copy ? copy.savedAt : Date.now();
          });
        });
      }
      function hasKey(id) { return !!keyFor(id); }
      var signInUrl = computed(function () {
        return 'auth.php?action=start' + (card.value && view.value === 'card' ? '&return=' + encodeURIComponent(card.value.id) : '');
      });
      function signOut() {
        request('signout', { body: {} }).then(function () {
          session.signedIn = false; session.email = ''; session.canCreate = false;
          showToast('Signed out');
          if (view.value === 'card') refresh();
        }).catch(function () { showToast('Sign-out didn’t go through. Try again.'); });
      }
      function readSignInResult() {
        var params = new URLSearchParams(location.search);
        var result = params.get('signin');
        if (!result) return;
        params.delete('signin');
        var query = params.toString();
        history.replaceState(null, '', location.pathname.replace(/index\.php$/, '') + (query ? '?' + query : ''));
        showToast(SIGN_IN_MESSAGES[result] || SIGN_IN_MESSAGES.error);
      }

      /** Shows a scorecard. savedAt is set when it is the copy saved on this phone. */
      function enterCard(c, savedAt) {
        normalize(c);
        version = c.version || 0;
        if (c.editKey) rememberKey(c.id, c.editKey);
        serverCopy = clone(c);
        if (savedAt) {
          phoneCopyAt.value = savedAt;
        } else {
          phoneCopyAt.value = 0;
          lastSeenAt.value = Date.now();
          saveCardCopy(c);
        }
        rebuildCard();
        ticked.value = false;
        view.value = 'card';
        var shown = card.value;
        var firstOpen = shown.events.find(function (ev) { return S.scoreEvent(ev, shown.points).entered === 0; });
        openId.value = firstOpen ? firstOpen.id : null;
        document.title = shown.name + ' · Swim Scorecard';
        nextTick(function () {
          watchBoard();
          setTimeout(function () { ticked.value = true; }, 50);
        });
        schedulePoll();
      }

      function openCard(id) {
        pendingId.value = id;
        view.value = 'loading';
        card.value = null;
        serverCopy = null;
        Promise.all([readCardCopy(id), loadBox(id)]).then(function (got) {
          if (pendingId.value !== id) return;
          var copy = got[0];
          if (copy && view.value === 'loading') enterCard(copy.card, copy.savedAt || 1);
          pump(id, true);
          request('get', { id: id, timeout: 10000 }).then(function (c) {
            if (pendingId.value !== id) return;
            if (view.value === 'card' && card.value && card.value.id === id) adopt(c, false);
            else enterCard(c, 0);
          }).catch(function (err) {
            if (pendingId.value !== id) return;
            if (err.status === 404 || err.status === 400) {
              if (err.status === 404) discardBox(id);
              loadError.value = 'Check that the link was copied in full, or start a new scorecard.';
              view.value = 'missing';
            } else if (view.value !== 'card') {
              loadError.value = err.status ? err.message : 'The server couldn’t be reached, and this phone doesn’t have a saved copy of this scorecard yet. Check your connection and try again.';
              view.value = 'error';
            }
            // Otherwise keep showing the copy saved on this phone. Polling keeps trying.
          });
        });
      }

      function route() {
        var id = idFromUrl();
        clearTimeout(pollTimer);
        if (id === 'invalid') {
          view.value = 'missing';
          loadError.value = 'Check that the link was copied in full, or start a new scorecard.';
        } else if (id) {
          if (!card.value || card.value.id !== id || view.value !== 'card') openCard(id);
        } else {
          card.value = null;
          serverCopy = null;
          pendingId.value = null;
          view.value = 'start';
          document.title = 'Swim Scorecard';
          loadList();
        }
      }

      function goToCard(id) {
        history.pushState(null, '', '?s=' + encodeURIComponent(id));
        route();
      }

      function goHome() {
        // Unsent entries stay saved on this phone and keep sending in the background.
        closeSheet();
        history.pushState(null, '', location.pathname);
        route();
      }

      function createCard() {
        var name = newName.value.trim();
        startError.value = '';
        if (!name) { startError.value = 'Enter a name for the scorecard, like JD vs Bville.'; return; }
        if (!session.canCreate) { startError.value = 'Sign in with Google to start a scorecard.'; return; }
        creating.value = true;
        request('create', { body: { name: name } }).then(function (c) {
          creating.value = false;
          newName.value = '';
          history.pushState(null, '', '?s=' + encodeURIComponent(c.id));
          pendingId.value = c.id;
          enterCard(c, 0);
        }).catch(function (err) {
          creating.value = false;
          startError.value = err.status ? err.message : 'The server couldn’t be reached. Check your connection and try again.';
          if (err.status === 401) loadSession();
        });
      }

      // ---------- entering places ----------
      /**
       * Every entry says what this phone was showing for the place ("was") and which other
       * results it was showing as waiting ("knew"), so the server can tell an entry made in
       * full view of the scorecard from one made while this phone was out of touch.
       */
      function pick(ev, slot, value) {
        if (!canEdit.value) return;
        var was = ev.places[slot] || '';
        var knew = altsAt(ev, slot).slice();
        // On a flagged place a tap answers "which is right?", so tapping the selected result keeps it.
        var next = was === value && !knew.length ? '' : value;
        queueChange({ op: 'set', event: ev.id, slot: slot, value: next, was: was, knew: knew });
        if (next === 'H' || next === 'A') {
          var info = scores.value[ev.id].slots[slot];
          if (info && info.over && info.matters) {
            showToast(teamOf(next) + ' already has ' + scores.value[ev.id].cap + ' scoring. This one gets no points.');
          }
        }
        if (navigator.vibrate) { try { navigator.vibrate(8); } catch (e) { /* not supported */ } }
      }
      function setSplit(ev, start, home) {
        queueChange({ op: 'split', event: ev.id, slot: start, home: home });
      }
      function addPlace(ev) {
        if (ev.places.length < MAX_PLACES) queueChange({ op: 'slots', event: ev.id, count: ev.places.length + 1 });
      }
      function askClear(ev) {
        clearTarget.value = ev;
        sheet.value = 'clear';
      }
      function confirmClear() {
        var target = clearTarget.value;
        var ev = target && card.value ? card.value.events.find(function (e) { return e.id === target.id; }) : null;
        if (ev) queueChange({ op: 'clear', event: ev.id, was: ev.places.slice(), knew: clone(ev.alts || {}) });
        closeSheet();
        if (ev) showToast('Event cleared');
      }
      function scrollToEvent(id) {
        nextTick(function () {
          var el = document.getElementById('event-' + id);
          if (!el) return;
          var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
        });
      }
      function toggle(id) {
        openId.value = openId.value === id ? null : id;
        if (openId.value) scrollToEvent(id);
      }
      function nextEvent(i) {
        var next = card.value.events[i + 1];
        openId.value = next ? next.id : null;
        if (next) scrollToEvent(next.id);
      }

      // ---------- locking ----------
      var locking = ref(false);
      function setLock(locked) {
        if (!card.value || !card.value.canLock || locking.value) return;
        if (unsentCount(card.value.id)) { showToast('Still saving entries. Try again in a moment.'); pump(card.value.id, true); return; }
        locking.value = true;
        request('lock', { id: card.value.id, body: { locked: locked } }).then(function (c) {
          locking.value = false;
          adopt(c, true);
          showToast(locked ? 'Scorecard locked' : 'Scorecard unlocked');
          if (sheet.value === 'settings') closeSheet();
        }).catch(function (err) {
          locking.value = false;
          showToast(err.status ? err.message : 'That didn’t go through. Check your connection and try again.');
          refresh();
        });
      }

      // ---------- sheets ----------
      var sheetTitle = computed(function () {
        return { share: 'Share this scorecard', rename: 'Rename', settings: 'Scorecard settings', clear: 'Clear this event?', discard: 'Discard unsent entries?' }[sheet.value] || '';
      });
      function closeSheet() { sheet.value = null; formError.value = ''; copied.value = ''; }

      var viewUrl = computed(function () {
        return card.value ? location.origin + location.pathname.replace(/index\.php$/, '') + '?s=' + encodeURIComponent(card.value.id) : '';
      });
      var scorerUrl = computed(function () {
        if (!card.value || !card.value.isScorer) return '';
        var key = card.value.editKey || keyFor(card.value.id);
        return key ? viewUrl.value + '&k=' + encodeURIComponent(key) : '';
      });
      var shareUrl = computed(function () { return scorerUrl.value || viewUrl.value; });
      var qrSvg = computed(function () {
        if (!shareUrl.value || typeof window.qrcode !== 'function') return '';
        var qr = window.qrcode(0, 'M');
        qr.addData(shareUrl.value);
        qr.make();
        return qr.createSvgTag({ cellSize: 4, margin: 8 });
      });
      var canShare = typeof navigator.share === 'function';

      function openShare() { copied.value = ''; sheet.value = 'share'; }
      function copyLink(which) {
        var url = which === 'view' ? viewUrl.value : shareUrl.value;
        var inputId = which === 'view' ? 'view-url' : 'share-url';
        var done = function (ok) {
          if (ok) { copied.value = which || 'main'; setTimeout(function () { copied.value = ''; }, 2500); }
          else showToast('Press and hold the link to copy it');
        };
        var fallback = function () {
          var input = document.getElementById(inputId);
          if (!input) return done(false);
          input.focus(); input.select();
          var ok = false;
          try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
          done(ok);
        };
        if (navigator.clipboard && window.isSecureContext) {
          navigator.clipboard.writeText(url).then(function () { done(true); }, fallback);
        } else {
          fallback();
        }
      }
      function nativeShare() {
        var text = scorerUrl.value ? 'Help score ' + card.value.name : 'Follow ' + card.value.name + ' live';
        if (!scorerUrl.value && card.value.locked) text = 'Final score: ' + card.value.name;
        navigator.share({ title: card.value.name, text: text, url: shareUrl.value }).catch(function () { /* closed */ });
      }

      function openRename() {
        if (!canEdit.value) return;
        draftName.value = card.value.name;
        formError.value = '';
        sheet.value = 'rename';
        nextTick(function () { var el = document.getElementById('rename-input'); if (el) el.focus(); });
      }
      function saveName() {
        var name = draftName.value.trim();
        if (!name) { formError.value = 'Enter a name for the scorecard.'; return; }
        queueChange({ op: 'rename', name: name });
        document.title = name + ' · Swim Scorecard';
        closeSheet();
        showToast('Name saved');
      }

      var draftTeams = ref([]);
      var draftLimits = reactive({ individual: '3', relay: '2' });
      function openSettings() {
        if (!canEdit.value && !(card.value && card.value.canLock)) return;
        draftTeams.value = teams.value.map(function (t) { return { name: t.name, color: t.color }; });
        draftLimits.individual = String(limitsOf(card.value).individual);
        draftLimits.relay = String(limitsOf(card.value).relay);
        var counter = 0;
        draftEvents.value = card.value.events.map(function (ev) {
          return { key: 'k' + (counter++), id: ev.id, name: ev.name, relay: ev.relay, hasPlaces: ev.places.some(function (v) { return v !== ''; }) };
        });
        draftPoints.individual = card.value.points.individual.map(String);
        draftPoints.relay = card.value.points.relay.map(String);
        while (draftPoints.individual.length < POINT_ROWS) draftPoints.individual.push('0');
        while (draftPoints.relay.length < POINT_ROWS) draftPoints.relay.push('0');
        formError.value = '';
        settingsTab.value = 'teams';
        sheet.value = 'settings';
      }
      function chipStyle(color) {
        var pal = palette(color);
        return { background: pal.base, color: pal.on };
      }
      function pickSwatch(i, color) { draftTeams.value[i].color = color; }
      function saveTeams() {
        var list = draftTeams.value.map(function (t) { return { name: String(t.name || '').trim(), color: String(t.color || '').toUpperCase() }; });
        var blank = list.findIndex(function (t) { return !t.name; });
        if (blank >= 0) { formError.value = 'Team ' + (blank + 1) + ' needs a name.'; return; }
        if (list.some(function (t) { return Array.from(t.name).length > 10; })) { formError.value = 'Keep team names to 10 characters so they fit on the buttons.'; return; }
        if (list.some(function (t) { return !/^#[0-9A-F]{6}$/.test(t.color); })) { formError.value = 'Pick a color for each team.'; return; }
        if (list[0].name.toLowerCase() === list[1].name.toLowerCase()) { formError.value = 'Give the two teams different names.'; return; }
        queueChange({ op: 'teams', teams: list });
        closeSheet();
        showToast('Teams saved');
      }
      var removedWithPlaces = computed(function () {
        if (!card.value || sheet.value !== 'settings') return 0;
        var kept = {};
        draftEvents.value.forEach(function (e) { kept[e.id] = true; });
        return card.value.events.filter(function (ev) {
          return !kept[ev.id] && ev.places.some(function (v) { return v !== ''; });
        }).length;
      });
      function moveEvent(k, dir) {
        var list = draftEvents.value.slice();
        var item = list.splice(k, 1)[0];
        list.splice(k + dir, 0, item);
        draftEvents.value = list;
      }
      function removeEvent(k) {
        var list = draftEvents.value.slice();
        list.splice(k, 1);
        draftEvents.value = list;
      }
      function addEvent() {
        var id = 'n' + Math.random().toString(36).slice(2, 10);
        draftEvents.value = draftEvents.value.concat([{ key: id, id: id, name: '', relay: false, hasPlaces: false }]);
        nextTick(function () {
          var inputs = document.querySelectorAll('[aria-label$=" name"]');
          if (inputs.length) inputs[inputs.length - 1].focus();
        });
      }
      function saveEvents() {
        var list = draftEvents.value;
        if (!list.length) { formError.value = 'Keep at least one event.'; return; }
        if (list.length > 30) { formError.value = 'A scorecard can have up to 30 events.'; return; }
        var blank = list.findIndex(function (e) { return !e.name.trim(); });
        if (blank >= 0) { formError.value = 'Event ' + (blank + 1) + ' needs a name.'; return; }
        queueChange({ op: 'events', events: list.map(function (e) { return { id: e.id, name: e.name.trim(), relay: !!e.relay }; }) });
        closeSheet();
        showToast('Events saved');
      }
      function resetPoints() {
        draftPoints.individual = DEFAULT_POINTS.individual.map(String);
        draftPoints.relay = DEFAULT_POINTS.relay.map(String);
      }
      function parsePoints(list) {
        var out = [];
        for (var i = 0; i < list.length; i++) {
          var raw = String(list[i] === undefined || list[i] === null ? '' : list[i]).trim();
          if (raw === '') { out.push(0); continue; }
          var n = Number(raw);
          if (!isFinite(n) || n < 0 || n > 100) return null;
          out.push(Math.round(n * 100) / 100);
        }
        return out;
      }
      function savePoints() {
        var individual = parsePoints(draftPoints.individual);
        var relay = parsePoints(draftPoints.relay);
        if (!individual || !relay) { formError.value = 'Points must be numbers from 0 to 100.'; return; }
        var li = Number(String(draftLimits.individual).trim()), lr = Number(String(draftLimits.relay).trim());
        if (!Number.isInteger(li) || !Number.isInteger(lr) || li < 0 || lr < 0 || li > MAX_PLACES || lr > MAX_PLACES) {
          formError.value = 'Scorers per team must be whole numbers from 0 to ' + MAX_PLACES + '. Use 0 for no limit.';
          return;
        }
        queueChange({ op: 'limits', individual: li, relay: lr });
        queueChange({ op: 'points', individual: individual, relay: relay });
        closeSheet();
        showToast('Points saved');
      }

      // ---------- small helpers ----------
      function showToast(message, ms) {
        toast.value = message;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { toast.value = ''; }, ms || 2800);
      }
      function icon(name) {
        var inner = ICONS[name] || '';
        return '<svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + inner + '</svg>';
      }
      function timeOf(ts) {
        return ts ? new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'the last update';
      }
      function when(ts) {
        if (!ts) return '';
        var d = new Date(ts), now = new Date();
        var time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        if (d.toDateString() === now.toDateString()) return 'Today, ' + time;
        return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' }) + ', ' + time;
      }
      function watchBoard() {
        if (observer) observer.disconnect();
        if (!board.value || !('IntersectionObserver' in window)) { boardVisible.value = true; return; }
        observer = new IntersectionObserver(function (entries) {
          boardVisible.value = entries[0].isIntersecting;
        }, { rootMargin: '-60px 0px 0px 0px' });
        observer.observe(board.value);
      }

      // ---------- lifecycle ----------
      function sendAll() { Object.keys(boxes).forEach(function (id) { pump(id, true); }); }
      function resume() {
        sendAll();
        if (view.value === 'card') poll();
        else if (view.value === 'start') loadList();
      }
      function registerOfflineCopy() {
        if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
        navigator.serviceWorker.register('sw.php', { scope: './' }).catch(function () { /* the app still works online */ });
      }

      Vue.onMounted(function () {
        window.addEventListener('popstate', route);
        document.addEventListener('visibilitychange', function () {
          if (document.hidden) sendBeforeLeaving();
          else resume();
        });
        window.addEventListener('pagehide', sendBeforeLeaving);
        window.addEventListener('pageshow', function (e) { if (e.persisted) resume(); });
        window.addEventListener('online', function () { net.online = true; resume(); });
        window.addEventListener('offline', function () { net.online = false; });
        // Another tab on this phone changed a scorecard's unsent entries.
        window.addEventListener('storage', function (e) {
          if (!e.key || e.key.indexOf(STORE_PREFIX + 'outbox:') !== 0) return;
          var id = e.key.slice((STORE_PREFIX + 'outbox:').length);
          if (/^[A-Za-z0-9]{12}$/.test(id)) loadBox(id).then(function () { pump(id); });
        });
        window.addEventListener('keydown', function (e) { if (e.key === 'Escape' && sheet.value) closeSheet(); });
        readSignInResult();
        loadSession();
        route();
        loadAllBoxes().then(sendAll);
        registerOfflineCopy();
      });

      return {
        view: view, card: card, pendingId: pendingId, loadError: loadError,
        newName: newName, creating: creating, startError: startError, nameInput: nameInput,
        session: session, cardList: cardList, listLoaded: listLoaded, listError: listError, hasKey: hasKey,
        net: net, outboxNotice: outboxNotice, offlineNote: offlineNote, listFromPhone: listFromPhone, unsentCount: unsentCount,
        retryBox: retryBox, askDiscard: askDiscard, confirmDiscard: confirmDiscard, timeOf: timeOf,
        signInUrl: signInUrl, signOut: signOut, canEdit: canEdit, viewUrl: viewUrl, scorerUrl: scorerUrl,
        teams: teams, teamName: teamName, teamStyle: teamStyle, options: options, SWATCHES: SWATCHES,
        draftTeams: draftTeams, draftLimits: draftLimits, chipStyle: chipStyle, pickSwatch: pickSwatch, saveTeams: saveTeams,
        locking: locking, setLock: setLock, displayPlaces: displayPlaces, isOver: isOver, rowNote: rowNote,
        chipClass: chipClass, shownIssues: shownIssues,
        openId: openId, board: board, boardVisible: boardVisible, ticked: ticked,
        sheet: sheet, sheetTitle: sheetTitle, settingsTab: settingsTab, draftName: draftName, draftEvents: draftEvents,
        draftPoints: draftPoints, formError: formError, clearTarget: clearTarget, copied: copied, toast: toast,
        scores: scores, totals: totals, leader: leader, homeShare: homeShare, syncLabel: syncLabel, syncDot: syncDot,
        shareUrl: shareUrl, qrSvg: qrSvg, canShare: canShare, removedWithPlaces: removedWithPlaces,
        MAX_PLACES: MAX_PLACES, POINT_ROWS: POINT_ROWS,
        fmt: S.fmt, ordinal: S.ordinal, icon: icon, when: when,
        needsAttention: needsAttention, movedTo: movedTo, rowPoints: rowPoints, pointsClass: pointsClass,
        isFlagged: isFlagged, isAlt: isAlt, flagChoices: flagChoices, flagText: flagText,
        flagged: flagged, flagNotice: flagNotice, showFlagged: showFlagged,
        tiesEndingAt: tiesEndingAt, splitOptions: splitOptions, splitLabel: splitLabel, issueText: issueText, shortField: shortField,
        createCard: createCard, openCard: openCard, goToCard: goToCard, goHome: goHome,
        pick: pick, setSplit: setSplit, addPlace: addPlace, askClear: askClear, confirmClear: confirmClear,
        toggle: toggle, nextEvent: nextEvent,
        closeSheet: closeSheet, openShare: openShare, copyLink: copyLink, nativeShare: nativeShare,
        openRename: openRename, saveName: saveName,
        openSettings: openSettings, moveEvent: moveEvent, removeEvent: removeEvent, addEvent: addEvent, saveEvents: saveEvents,
        resetPoints: resetPoints, savePoints: savePoints
      };
    }
  });

  app.mount('#app');
})();
