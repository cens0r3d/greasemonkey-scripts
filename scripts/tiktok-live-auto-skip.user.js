// ==UserScript==
// @name         TikTok LIVE · Auto-Skip
// @namespace    cens0r3d.tiktok.autoskip
// @version      1.0.0
// @description  Skips TikTok LIVE streams tagged as promotional content ("Werbeinhalt", "Promotional content", "Paid partnership") in the LIVE feed automatically. Multilingual detection, drag-and-drop badge, stats, kill switch on Alt+S.
// @author       cens0r3d
// @match        https://www.tiktok.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @noframes
// @license      MIT
// ==/UserScript==

/**
 * Auto-Skip for promoted TikTok LIVEs.
 *
 * 1. DETECT   The big LIVE feed card currently in view on tiktok.com/live. A
 *             short text node whose whole text is a promo label ("Werbeinhalt",
 *             "Bezahlte Partnerschaft", "Promotional content", "Paid
 *             partnership", ...) marks the stream. These labels come from the
 *             same feed_room_labels pipeline as "Guests" / "Co-host", and text
 *             is matched instead of TikTok's rotating class names, so this
 *             survives UI language changes and class-name churn.
 * 2. GUARD    Each card carries a second, invisible overlay copy (opacity: 0),
 *             so hidden labels are ignored and only the visible active card
 *             counts. Labels on neighbour cards or in chat text do nothing.
 * 3. ACT      Clicks the round next-stream arrow at the right edge of the card,
 *             because the feed paginates instead of scrolling. It escalates:
 *             direct click() -> full pointer sequence -> ArrowDown key events.
 *             Success is only counted after the active card really changed.
 * 4. LIMIT    After maxConsecutiveSkips skips in a row the script pauses (badge
 *             shows "Limit") until a stream without a label shows up again.
 */

(() => {
  'use strict';

  const VERSION = '1.0.0';
  const LOG = '[AutoSkip]';

  /* ------------------------------------------------------------------ config */

  const CONFIG = {
    mode: 'skip',             // 'skip' = advance automatically | 'off' = observe only
    scanIntervalMs: 400,      // minimum gap between two DOM scans
    clickCooldownMs: 1200,    // minimum gap between two skip clicks
    retryDelayMs: 900,        // grace period before a click is considered failed
    maxClickLevel: 3,         // escalation steps per card
    maxConsecutiveSkips: 10,  // 0 = unlimited; pause after this many skips in a row
    playerRedirect: true,     // tagged /@user/live page -> back to the /live feed
    badge: true,              // show the status badge
    badgeTop: 84,             // badge offset from the top (px)
    badgeRight: 16,           // badge offset from the right (px)
    hotkey: true,             // Alt+S toggles Auto-Skip
    debug: false,             // console logging
  };

  // Labels TikTok uses to mark commercial LIVEs (German first).
  const LABEL_WORDS = [
    'werbeinhalt', 'bezahlte\\s+partnerschaft',
    'promotional\\s+content', 'paid\\s+partnership', 'commercial\\s+content', 'branded\\s+content',
    'contenu\\s+promotionnel', 'partenariat\\s+r[ée]mun[ée]r[ée]',
    'contenido\\s+promocional', 'colaboraci[óo]n\\s+pagada',
    'contenuto\\s+promozionale', 'collaborazione\\s+sponsorizzata',
    'promotionele\\s+inhoud', 'betaald\\s+partnerschap',
    'conte[úu]do\\s+promocional', 'parceria\\s+paga',
    'tre[śs][ćc]\\s+promocyjna', 'płatna\\s+wsp[óo]łpraca',
    'tan[ıi]t[ıi]m\\s+i[çc]eri[ğg]i', '[üu]cretli\\s+ortakl[ıi][ğg][ıi]',
    'рекламный\\s+контент', 'платное\\s+партн[её]рство',
    'プロモーション\\s*コンテンツ', '홍보\\s*콘텐츠', '推[广廣]内容',
  ];
  // The whole text node has to be the label (optionally followed by "· Brand").
  const RX_LABEL = new RegExp('^(?:' + LABEL_WORDS.join('|') + ')(?:\\s*[·•|]\\s*\\S.{0,40})?$', 'iu');

  /* ----------------------------------------------------------------- storage */
  // Greasemonkey 4 dropped the legacy GM_* names, so fall back to localStorage.

  const PREFIX = 'ttAutoSkip:';
  const store = {
    get(key, fallback) {
      try {
        if (typeof GM_getValue === 'function') {
          const value = GM_getValue(PREFIX + key, fallback);
          return value === undefined ? fallback : value;
        }
        const raw = localStorage.getItem(PREFIX + key);
        return raw === null ? fallback : raw;
      } catch (err) { return fallback; }
    },
    set(key, value) {
      try {
        if (typeof GM_setValue === 'function') GM_setValue(PREFIX + key, value);
        else localStorage.setItem(PREFIX + key, String(value));
      } catch (err) { /* storage blocked */ }
    },
  };

  const state = {
    mode: store.get('mode', CONFIG.mode) === 'off' ? 'off' : 'skip',
    totalSkips: Number(store.get('total', 0)) || 0,
    consecutive: 0,
    stopped: false,
    pending: null,            // { key, level, until } while a click is being verified
    lastClickAt: 0,
    lastScanAt: 0,
  };

  const log = (...args) => { if (CONFIG.debug) console.log(LOG, ...args); };
  const norm = (text) => (text || '').replace(/\s+/g, ' ').trim();
  const onFeed = () => location.pathname === '/live' || location.pathname === '/live/';
  const onRoom = () => /^\/@[^/]+\/live\/?$/.test(location.pathname);
  const api = {
    navigate(url) { location.assign(url); },
  };

  /* -------------------------------------------------------------- DOM helpers */

  function hiddenByAncestors(el) {
    for (let p = el; p; p = p.parentElement) {
      const style = getComputedStyle(p);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
      const opacity = parseFloat(style.opacity);
      if (!Number.isNaN(opacity) && opacity === 0) return true;
    }
    return false;
  }

  function visibleArea(el) {
    const r = el.getBoundingClientRect();
    const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
    return w > 0 && h > 0 ? w * h : 0;
  }

  // The big feed card that is currently on screen.
  function findActiveCard() {
    let best = null, bestArea = 0;
    document.querySelectorAll('[data-e2e="discover-list-live-card"]').forEach((card) => {
      const area = visibleArea(card);
      if (area > bestArea && area >= 40000 && !hiddenByAncestors(card)) { best = card; bestArea = area; }
    });
    return best;
  }

  // Does this subtree contain a visible promo label?
  function hasLabel(root) {
    if (!root) return false;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let node, chars = 0;
    while ((node = walker.nextNode())) {
      const text = norm(node.nodeValue);
      if (!text) continue;
      chars += text.length;
      if (chars > 6000) return false; // subtree too big -> no match
      const parent = node.parentElement;
      if (!parent) continue;
      if (text.length <= 60 && RX_LABEL.test(text) && !hiddenByAncestors(parent)) return true;
    }
    return false;
  }

  function cardKey(card) {
    return norm(card.textContent).slice(0, 300);
  }

  // The round "next stream" arrow at the right edge of the active card.
  function findNextArrow(card) {
    if (!card) return null;
    const cr = card.getBoundingClientRect();
    const midY = cr.top + cr.height / 2;
    const roundArrow = (el) => {
      if (!el || el === card || card.contains(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 26 || r.width > 60 || Math.abs(r.width - r.height) > 4) return false;
      if (r.right <= cr.right - 160 || r.left >= innerWidth) return false;
      return getComputedStyle(el).cursor === 'pointer' && !!el.querySelector('svg') && visibleArea(el) > 0;
    };

    const hits = new Set();
    // 1. Hit test: the arrow sits at the right edge of the card, a bit below the middle.
    const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint.bind(document) : null;
    for (const dx of hit ? [44, 36, 56] : []) {
      for (const dy of [20, 16, 26]) {
        let p = hit(Math.min(cr.right - dx, innerWidth - 2), midY + dy);
        for (let i = 0; p && i < 5 && !card.contains(p); i++, p = p.parentElement) {
          if (roundArrow(p)) { hits.add(p); break; }
        }
      }
    }
    // 2. Fallback: round buttons at the right edge within the height of the card.
    if (!hits.size) {
      document.querySelectorAll('div, button, [role="button"]').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.top < cr.top || r.bottom > cr.bottom || r.left < cr.right - 160) return;
        if (roundArrow(el)) hits.add(el);
      });
    }
    const list = [...hits].filter((el) => el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2 > midY);
    list.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    return list[0] || null;
  }

  /* ------------------------------------------------ click technique (React) */

  function fire(el, type, Ctor, extra) {
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new (Ctor || MouseEvent)(type, Object.assign({
      bubbles: true, cancelable: true, composed: true, button: 0,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }, extra || {})));
  }

  function pointerSequence(el) {
    const P = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    fire(el, 'pointerover', P, { pointerId: 1, pointerType: 'mouse' });
    fire(el, 'pointerdown', P, { pointerId: 1, pointerType: 'mouse', buttons: 1 });
    fire(el, 'mousedown', MouseEvent, { buttons: 1 });
    fire(el, 'pointerup', P, { pointerId: 1, pointerType: 'mouse' });
    fire(el, 'mouseup', MouseEvent);
    fire(el, 'click', MouseEvent);
  }

  // Each level adds exactly one new technique.
  function dispatchSkip(el, level) {
    if (level <= 1) el.click();
    else if (level === 2) pointerSequence(el);
    else {
      fire(el, 'keydown', KeyboardEvent, { key: 'ArrowDown', code: 'ArrowDown' });
      fire(el, 'keyup', KeyboardEvent, { key: 'ArrowDown', code: 'ArrowDown' });
    }
  }

  /* ------------------------------------------------------- detection & flow */

  function nextInFeed(card, now) {
    const arrow = findNextArrow(card);
    if (!arrow) { log('no next arrow found'); return; }
    state.lastClickAt = now;
    state.pending = { key: cardKey(card), level: 1, until: now + CONFIG.retryDelayMs };
    dispatchSkip(arrow, 1);
    log('skip triggered');
  }

  function scan() {
    const now = Date.now();
    if (now - state.lastScanAt < CONFIG.scanIntervalMs) return;
    state.lastScanAt = now;
    if (!onFeed() && !onRoom()) { renderBadge(); return; }
    if (state.mode !== 'skip') { renderBadge(); return; }

    if (onRoom()) {
      if (CONFIG.playerRedirect && !state.pending) {
        const header = document.querySelector('[data-e2e="live-header-container"]');
        if (header && hasLabel(header)) {
          state.totalSkips++;
          store.set('total', state.totalSkips);
          state.pending = { key: 'room', level: 9, until: now + 4000 };
          log('label on stream page -> /live');
          renderBadge();
          api.navigate('https://www.tiktok.com/live');
        }
      }
      renderBadge();
      return;
    }

    const card = findActiveCard();
    if (!card) { renderBadge(); return; }
    const key = cardKey(card);

    if (state.pending) {
      if (now < state.pending.until) return;
      if (key !== state.pending.key) {
        state.pending = null;
        state.consecutive++;
        state.totalSkips++;
        store.set('total', state.totalSkips);
        if (CONFIG.maxConsecutiveSkips && state.consecutive >= CONFIG.maxConsecutiveSkips) {
          state.stopped = true;
          log('limit reached:', state.consecutive);
        }
        renderBadge();
        return;
      }
      const arrow = findNextArrow(card);
      if (!arrow || state.pending.level >= CONFIG.maxClickLevel) {
        log('skip failed');
        state.pending = null;
        return;
      }
      state.pending.level++;
      state.pending.until = now + CONFIG.retryDelayMs;
      dispatchSkip(arrow, state.pending.level);
      log('escalating to level', state.pending.level);
      return;
    }

    if (!hasLabel(card)) {
      if (state.consecutive || state.stopped) {
        state.consecutive = 0;
        state.stopped = false;
        renderBadge();
      }
      return;
    }
    if (state.stopped) return;
    if (now - state.lastClickAt < CONFIG.clickCooldownMs) return;
    nextInFeed(card, now);
  }

  /* -------------------------------------- badge (fixed, draggable, in-window) */

  const BADGE_ID = 'ttliveautoskip-badge';
  let badgeEl = null;
  let drag = null;
  let suppressClick = false;

  function renderBadge() {
    if (!badgeEl) return;
    let text, bg;
    if (state.mode !== 'skip') { text = 'Auto-Skip: OFF'; bg = '#4b5563'; }
    else if (state.stopped) { text = 'Auto-Skip: Limit · ' + state.totalSkips; bg = '#92400e'; }
    else { text = 'Auto-Skip: ON · ' + state.totalSkips; bg = '#166534'; }
    badgeEl.textContent = text;
    badgeEl.style.background = bg;
  }

  function ensureBadge() {
    const active = onFeed() || onRoom();
    if (!CONFIG.badge || !active) {
      if (badgeEl && badgeEl.isConnected) { badgeEl.remove(); badgeEl = null; }
      return;
    }
    if (badgeEl && badgeEl.isConnected) return;

    let el = document.getElementById(BADGE_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = BADGE_ID;
      el.style.cssText = 'position:fixed;z-index:2147483000;padding:6px 10px;border-radius:8px;' +
        'font:600 12px/1.2 system-ui,-apple-system,sans-serif;color:#fff;cursor:pointer;' +
        'user-select:none;touch-action:none;box-shadow:0 2px 10px rgba(0,0,0,.35);' +
        'border:1px solid rgba(255,255,255,.25);letter-spacing:.02em;white-space:nowrap;';
      const pos = String(store.get('pos', '')).split(',');
      el.style.top = (Number(pos[0]) || CONFIG.badgeTop) + 'px';
      el.style.right = (Number(pos[1]) || CONFIG.badgeRight) + 'px';
      el.title = 'Click: on/off · Alt+S · Double-click: reset position';
      el.addEventListener('click', () => {
        if (suppressClick) { suppressClick = false; return; }
        toggleMode();
      });
      el.addEventListener('dblclick', () => {
        store.set('pos', '');
        el.style.left = 'auto';
        el.style.right = CONFIG.badgeRight + 'px';
        el.style.top = CONFIG.badgeTop + 'px';
      });
      el.addEventListener('pointerdown', dragStart);
    }
    document.body.appendChild(el);
    badgeEl = el;
    renderBadge();
  }

  function dragStart(e) {
    if (e.button !== 0 || !badgeEl) return;
    const r = badgeEl.getBoundingClientRect();
    drag = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
  }

  function dragMove(e) {
    if (!drag || !badgeEl) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    badgeEl.style.left = (drag.left + dx) + 'px';
    badgeEl.style.top = (drag.top + dy) + 'px';
    badgeEl.style.right = 'auto';
  }

  function dragEnd() {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (!moved || !badgeEl) return;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 80);
    const r = badgeEl.getBoundingClientRect();
    const left = Math.min(Math.max(4, r.left), innerWidth - r.width - 4);
    const top = Math.min(Math.max(4, r.top), innerHeight - r.height - 4);
    badgeEl.style.left = left + 'px';
    badgeEl.style.top = top + 'px';
    store.set('pos', Math.round(top) + ',' + Math.round(innerWidth - (left + r.width)));
  }

  function clampBadge() {
    if (!badgeEl) return;
    const r = badgeEl.getBoundingClientRect();
    badgeEl.style.left = Math.min(Math.max(4, r.left), innerWidth - r.width - 4) + 'px';
    badgeEl.style.top = Math.min(Math.max(4, r.top), innerHeight - r.height - 4) + 'px';
    badgeEl.style.right = 'auto';
  }

  function setMode(mode) {
    state.mode = mode === 'off' ? 'off' : 'skip';
    store.set('mode', state.mode);
    state.pending = null;
    state.consecutive = 0;
    state.stopped = false;
    renderBadge();
  }
  function toggleMode() { setMode(state.mode === 'skip' ? 'off' : 'skip'); }

  /* ------------------------------------------------------------------- entry */

  document.addEventListener('pointermove', dragMove, true);
  document.addEventListener('pointerup', dragEnd, true);
  window.addEventListener('resize', clampBadge);
  document.addEventListener('keydown', (e) => {
    if (!CONFIG.hotkey || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.code !== 'KeyS' && (e.key || '').toLowerCase() !== 's') return;
    if (!onFeed() && !onRoom()) return;
    e.preventDefault();
    toggleMode();
  });

  window.__ttAutoSkip = {
    version: VERSION,
    state,
    config: CONFIG,
    api,
    tick: () => { state.lastScanAt = 0; scan(); },
    setMode,
    findActiveCard,
    findNextArrow,
    hasLabel,
  };

  setInterval(() => {
    try { ensureBadge(); scan(); } catch (err) { log(err); }
  }, 250);
  ensureBadge();
  scan();
})();
