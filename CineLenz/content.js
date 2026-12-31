(() => {
  'use strict';
  if (!document.body) return; // a picture or XML file opened on its own

  // Only one copy of this script may be active in a tab. After an update, tabs
  // that were already open still run the old copy; when a fresh one is injected
  // it announces itself and the old one shuts down.
  const TAKEOVER_EVENT = 'cinelenz:takeover';
  document.dispatchEvent(new Event(TAKEOVER_EVENT));

  const lifetime = new AbortController();
  function on(target, type, handler, options = {}) {
    target.addEventListener(type, handler, { signal: lifetime.signal, ...options });
  }

  let isSelecting = false;
  let isScanMode = false;
  let startX = 0, startY = 0;
  let overlay = null;
  let scanOverlay = null;
  let scanBadge = null;
  let apiKey = '';
  let tmdbApiKey = '';
  let dataSource = 'omdb'; // 'omdb' | 'tmdb': the one used for finding titles
  let watchCountry = 'IN'; // where-to-watch country, or 'off'
  let darkMode = true;
  let stickyMode = false;
  let textSelectEnabled = true;
  let comboArmed = true;      // ready to fire the next toggle once combo is fully released
  let ocrEngine = 'local'; // 'local' (on-device PP-OCR) | 'gemini'
  let geminiApiKey = '';
  let geminiModel = '';    // empty: background.js uses its default

  // ─── Activation combo ──────────────────────────────────
  // Mac keyboards route Ctrl+Alt combos through OS-level input-source
  // switching on some layouts, so Cmd (metaKey) + Option (altKey) is the
  // safer default there; Windows/Linux keep the original Ctrl+Alt+Z.
  // The combo itself is fully user-customizable from the popup (recorded
  // via a real keydown, so it's never limited to this default set).
  const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgentData?.platform || '');

  function defaultCombo() {
    return IS_MAC
      ? { ctrl: false, alt: true, shift: false, meta: true, key: 'z' }
      : { ctrl: true, alt: true, shift: false, meta: false, key: 'z' };
  }

  let activationCombo = defaultCombo();

  function formatComboLabel(combo) {
    const parts = [];
    if (combo.ctrl) parts.push('Ctrl');
    if (combo.meta) parts.push(IS_MAC ? 'Cmd' : 'Win');
    if (combo.alt) parts.push(IS_MAC ? 'Option' : 'Alt');
    if (combo.shift) parts.push('Shift');
    parts.push((combo.key || '').toUpperCase());
    return parts.join('+');
  }

  const CARD_CLASS = 'imdb-lens-card';
  const OVERLAY_CLASS = 'imdb-lens-overlay';
  const SELECT_BTN_CLASS = 'imdb-lens-select-btn';

  // ─── Settings ──────────────────────────────────────────
  const SECRET_SETTING_KEYS = ['omdbApiKey', 'tmdbApiKey', 'ocrSpaceApiKey', 'geminiApiKey'];
  const SETTING_KEYS = ['omdbApiKey', 'tmdbApiKey', 'dataSource', 'watchCountry', 'darkMode', 'stickyMode',
    'textSelectEnabled', 'ocrEngine', 'geminiApiKey', 'geminiModel', 'activationCombo'];

  function readCineLenzSettings(keys, callback) {
    chrome.storage.local.get(SECRET_SETTING_KEYS, (localSettings) => {
      chrome.storage.sync.get(keys, (syncSettings) => {
        const migrated = {};
        SECRET_SETTING_KEYS.forEach((key) => {
          if (localSettings[key] === undefined && syncSettings[key] !== undefined) migrated[key] = syncSettings[key];
        });
        const finish = () => callback({ ...syncSettings, ...localSettings, ...migrated });
        const legacyKeys = SECRET_SETTING_KEYS.filter((key) => syncSettings[key] !== undefined);
        if (Object.keys(migrated).length) {
          chrome.storage.local.set(migrated, () => chrome.storage.sync.remove(legacyKeys, finish));
        } else if (legacyKeys.length) {
          chrome.storage.sync.remove(legacyKeys, finish);
        } else {
          finish();
        }
      });
    });
  }

  function loadSettings() {
    readCineLenzSettings(SETTING_KEYS, (res) => {
      apiKey = res.omdbApiKey || '';
      tmdbApiKey = res.tmdbApiKey || '';
      dataSource = res.dataSource === 'tmdb' ? 'tmdb' : 'omdb';
      watchCountry = res.watchCountry || 'IN';
      darkMode = res.darkMode !== false;
      stickyMode = !!res.stickyMode;
      textSelectEnabled = res.textSelectEnabled !== false;
      ocrEngine = res.ocrEngine === 'gemini' ? 'gemini' : 'local';
      geminiApiKey = res.geminiApiKey || '';
      geminiModel = res.geminiModel || '';
      activationCombo = res.activationCombo && res.activationCombo.key ? res.activationCombo : defaultCombo();
      if (!textSelectEnabled) removeSelectBtn();
    });
  }

  // Every open tab hears about a change straight from storage, so the popup
  // doesn't need to message each one.
  function onStorageChanged(changes) {
    if ('stickyMode' in changes || 'activationCombo' in changes) {
      // Switching mid-use could leave the crosshair or a key "stuck"; reset cleanly.
      comboKeyHeld = false;
      comboArmed = true;
      exitScanMode();
    }
    if (SETTING_KEYS.some((key) => key in changes)) {
      responseCache.clear(); // e.g. a "wrong key" answer must not outlive the old key
      loadSettings();
    }
    if ('watchlist' in changes) refreshSaveButtons(changes.watchlist.newValue || []);
  }

  function activeApiKey() {
    return dataSource === 'tmdb' ? tmdbApiKey : apiKey;
  }

  function providerLabel() {
    return dataSource === 'tmdb' ? 'TMDB' : 'IMDb';
  }

  function missingKeyMessage() {
    return 'Add your ' + (dataSource === 'tmdb' ? 'TMDB' : 'OMDb') + ' API key first. Click the CineLenz icon, then the gear.';
  }

  // False once the extension has been updated or removed while this tab was open.
  function extensionAlive() {
    try { return !!(chrome.runtime && chrome.runtime.id); } catch { return false; }
  }

  const REFRESH_MESSAGE = 'CineLenz was updated. Refresh this page to use it again.';

  function onMessage(msg) {
    if (!msg) return;
    if (msg.action === 'contextMenuLookup') lookupSelectedText(msg.text);
    if (msg.action === 'posterLookup') lookupPosterImage(String(msg.srcUrl || ''));
  }

  function shutDown() {
    lifetime.abort();
    document.querySelectorAll('.' + CARD_CLASS).forEach(closeCard);
    [overlay, scanOverlay, scanBadge, selectBtn].forEach((el) => { if (el) el.remove(); });
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    } catch { /* this copy has already lost its connection */ }
  }
  on(document, TAKEOVER_EVENT, shutDown);

  // For suggest.js. Content scripts of one extension share an isolated world,
  // so this is not reachable from page scripts. Opens the exact title picked
  // from the autocomplete list, by ID.
  window.__cineLenzBridge = {
    async openById(card, id, query) {
      const movie = await fetchMovieById(id);
      if (!movie) return false;
      if (card.isConnected) renderMovieCard(card, movie, query);
      return true;
    }
  };

  // ─── Right-click lookup (sent by background.js) ────────
  // Deliberately ignores textSelectEnabled: that toggle only controls the
  // floating Rate button.
  let lastContext = null; // where the latest right-click landed
  on(document, 'contextmenu', (e) => {
    lastContext = { target: e.target, x: e.clientX, y: e.clientY };
  }, { capture: true });

  function lookupSelectedText(rawText) {
    const text = String(rawText || '').trim().replace(/\s+/g, ' ');
    // Anchor the card to the selection when it's visible in this frame;
    // otherwise (selection inside a text box or an iframe) use a neutral spot.
    let x = Math.round((window.innerWidth - 340) / 2);
    let y = 80;
    const sel = window.getSelection();
    if (sel && sel.rangeCount) {
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (rect && (rect.width > 0 || rect.height > 0)) {
        x = rect.left;
        y = rect.bottom + 8;
      }
    }
    removeSelectBtn(); // don't leave the floating button up next to the card
    if (text.length < 2) return;
    if (text.length > 100) {
      showErrorCard(x, y, 'That selection is too long to be a title. Select just the movie or show name.');
      return;
    }
    processTextSelection(text, x, y);
  }

  // ─── Key Tracking ──────────────────────────────────────
  // Ctrl/Alt/Shift/Meta state is read directly from the browser's own
  // e.ctrlKey / e.altKey / etc. flags on every event, rather than tracked
  // manually: manual tracking can desync if a keyup is ever missed. Only the
  // combo's non-modifier key needs explicit hold-tracking below.
  let comboKeyHeld = false;
  let heldCode = ''; // physical key that is down, so its release is always recognised

  // The letter or digit on the key. Falls back to the key's position when the
  // keyboard types something else there (a Hindi layout, Option on a Mac, or
  // Shift+1 giving "!"). Browser autofill sends key events with no key at all.
  function eventKey(e) {
    const key = typeof e.key === 'string' ? e.key.toLowerCase() : '';
    if (/^[a-z0-9]$/.test(key)) return key;
    const physical = /^(?:Key([A-Z])|(?:Digit|Numpad)([0-9]))$/.exec(e.code || '');
    return physical ? (physical[1] || physical[2]).toLowerCase() : key;
  }

  function isComboKey(e) {
    // The second test keeps shortcuts saved by version 1.0 (e.g. "!") working.
    return eventKey(e) === activationCombo.key
      || (typeof e.key === 'string' && e.key.toLowerCase() === activationCombo.key);
  }

  on(document, 'keydown', (e) => {
    if (isComboKey(e)) {
      comboKeyHeld = true;
      heldCode = e.code || '';
    }
    checkScanMode(e);
  }, { capture: true });

  on(document, 'keyup', (e) => {
    // While Cmd is down, a Mac never reports the letter's release, so letting
    // go of Cmd counts as well.
    if (isComboKey(e) || (heldCode && e.code === heldCode) || e.key === 'Meta') comboKeyHeld = false;
    checkScanMode(e);
  }, { capture: true });

  on(window, 'blur', () => {
    comboKeyHeld = false;
    comboArmed = true;
    exitScanMode();
  });

  function checkScanMode(e) {
    const active = isComboActive(e);

    if (!stickyMode) {
      if (active && !isScanMode) enterScanMode();
      if (!active && isScanMode) exitScanMode();
      return;
    }

    // Sticky mode: the combo is a TOGGLE, not a hold. Fire once when all 3
    // keys become pressed together, then wait for a full release before the
    // next press can toggle again; otherwise OS key-repeat while holding
    // would flip it back and forth continuously.
    if (active && comboArmed) {
      comboArmed = false;
      if (isScanMode) exitScanMode();
      else enterScanMode();
    } else if (!active) {
      comboArmed = true;
    }
  }

  // Exact match against every modifier (not just "these are down") so an
  // unrelated combo that happens to share a modifier with the user's
  // chosen shortcut can't accidentally trigger scan mode.
  function isComboActive(e) {
    return comboKeyHeld
      && !!e.ctrlKey === !!activationCombo.ctrl
      && !!e.altKey === !!activationCombo.alt
      && !!e.shiftKey === !!activationCombo.shift
      && !!e.metaKey === !!activationCombo.meta;
  }

  function enterScanMode() {
    if (!extensionAlive()) {
      if (!document.querySelector('.' + CARD_CLASS)) showErrorCard((window.innerWidth - 340) / 2, 80, REFRESH_MESSAGE);
      return;
    }
    isScanMode = true;
    getScanOverlay().style.display = 'block';
    const badge = getScanBadge();
    const comboLabel = formatComboLabel(activationCombo);
    badge.querySelector('.imdb-lens-scan-badge-text').textContent = stickyMode
      ? `Sticky mode locked — drag to select, press ${comboLabel} or Esc to release`
      : 'CineLenz Active — Drag to select poster';
    badge.style.display = 'flex';
  }

  function exitScanMode() {
    isScanMode = false;
    isSelecting = false;
    if (scanOverlay) scanOverlay.style.display = 'none';
    if (scanBadge) scanBadge.style.display = 'none';
    if (overlay) overlay.style.display = 'none';
  }

  // Some sites swap out the whole <body> while you browse, which throws our
  // elements away; put them back when that has happened.
  function attached(element) {
    if (!element.isConnected) document.body.appendChild(element);
    return element;
  }

  function getScanOverlay() {
    if (!scanOverlay) {
      scanOverlay = document.createElement('div');
      scanOverlay.className = 'imdb-lens-scan-overlay';
      scanOverlay.style.cssText = `
        position: fixed; top: 0; left: 0; right: 0; bottom: 0;
        z-index: 2147483645; cursor: crosshair !important; display: none;
      `;
      on(scanOverlay, 'mousedown', beginSelection, { capture: true });
    }
    return attached(scanOverlay);
  }

  function getScanBadge() {
    if (!scanBadge) {
      scanBadge = document.createElement('div');
      scanBadge.className = 'imdb-lens-scan-badge';
      scanBadge.innerHTML = `
        <span style="font-size:16px;">➕</span>
        <span class="imdb-lens-scan-badge-text"></span>
      `;
      scanBadge.style.display = 'none';
    }
    return attached(scanBadge);
  }

  function getOverlay() {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = OVERLAY_CLASS;
    }
    return attached(overlay);
  }

  // ─── Drawing the selection box ─────────────────────────
  function drawSelection(e) {
    const box = {
      x: Math.min(e.clientX, startX),
      y: Math.min(e.clientY, startY),
      w: Math.abs(e.clientX - startX),
      h: Math.abs(e.clientY - startY)
    };
    const ov = getOverlay();
    ov.style.left = box.x + 'px';
    ov.style.top = box.y + 'px';
    ov.style.width = box.w + 'px';
    ov.style.height = box.h + 'px';
    return box;
  }

  function beginSelection(e) {
    if (!isScanMode || e.button !== 0) return;
    removeExistingCards(); // an old card must not get in the way of the new box
    isSelecting = true;
    startX = e.clientX;
    startY = e.clientY;
    drawSelection(e);
    getOverlay().style.display = 'block';
    e.preventDefault();
    e.stopPropagation();
  }

  // Followed on the window, so the drag ends properly wherever the mouse is released.
  on(window, 'mousemove', (e) => {
    if (!isSelecting) return;
    if (!(e.buttons & 1)) { // the button was released outside the browser
      isSelecting = false;
      getOverlay().style.display = 'none';
      return;
    }
    drawSelection(e);
  }, { capture: true });

  on(window, 'mouseup', (e) => {
    if (!isSelecting || e.button !== 0) return;
    isSelecting = false;
    const { x, y, w, h } = drawSelection(e);
    getOverlay().style.display = 'none';
    e.preventDefault();
    e.stopPropagation();
    if (w < 30 || h < 30) return;
    if (!activeApiKey()) {
      showErrorCard(x + w, y, missingKeyMessage());
      return;
    }
    processSelection(x, y, w, h);
  }, { capture: true });

  // ─── Select Text → Rating Popup ────────────────────────
  // Lets someone highlight a title mentioned anywhere on the page (a
  // comment, a caption, a headline...) and get a small "Rate" button next
  // to the selection instead of having to screenshot/OCR a poster.
  let selectBtn = null;
  let lastSelectionText = '';

  function getSelectBtn() {
    if (!selectBtn) {
      selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = SELECT_BTN_CLASS;
      selectBtn.innerHTML = '🎬 <span>Rate</span>';
      selectBtn.style.display = 'none';
      on(selectBtn, 'mousedown', (e) => {
        // Prevent this click from collapsing the text selection before we
        // read it inside the click handler below.
        e.preventDefault();
        e.stopPropagation();
      });
      on(selectBtn, 'click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const text = lastSelectionText;
        const rect = selectBtn.getBoundingClientRect();
        removeSelectBtn();
        if (text) processTextSelection(text, rect.left, rect.bottom + 8);
      });
    }
    return attached(selectBtn);
  }

  function removeSelectBtn() {
    if (selectBtn) selectBtn.style.display = 'none';
    lastSelectionText = '';
  }

  function showSelectBtnNear(rect, text) {
    lastSelectionText = text;
    const btn = getSelectBtn();
    btn.style.display = 'flex';
    // Measure after becoming visible so offsetWidth/Height are accurate.
    const btnWidth = btn.offsetWidth || 90;
    const btnHeight = btn.offsetHeight || 30;
    let left = rect.left + (rect.width / 2) - (btnWidth / 2);
    let top = rect.top - btnHeight - 8;
    if (top < 4) top = rect.bottom + 8; // flip below the selection if it'd go off-screen above
    left = Math.max(4, Math.min(left, window.innerWidth - btnWidth - 4));
    top = Math.max(4, Math.min(top, window.innerHeight - btnHeight - 4));
    btn.style.left = left + 'px';
    btn.style.top = top + 'px';
  }

  function handleTextSelection() {
    if (!textSelectEnabled || isScanMode || isSelecting) return;
    // Let the browser finish settling the selection first.
    setTimeout(() => {
      const sel = window.getSelection();
      const text = sel ? sel.toString().trim().replace(/\s+/g, ' ') : '';
      if (!text || text.length < 2 || text.length > 100 || !sel.rangeCount) {
        removeSelectBtn();
        return;
      }
      // Don't offer to "rate" text selected inside our own UI (the card,
      // the manual-search input, or the button itself).
      const anchorNode = sel.anchorNode;
      const anchorEl = anchorNode && anchorNode.nodeType === 1 ? anchorNode : anchorNode?.parentElement;
      if (anchorEl && (anchorEl.closest('.' + CARD_CLASS) || anchorEl.closest('.' + SELECT_BTN_CLASS))) {
        return;
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        removeSelectBtn();
        return;
      }
      showSelectBtnNear(rect, text);
    }, 10);
  }

  on(document, 'mouseup', handleTextSelection);
  on(document, 'selectionchange', () => {
    if (!selectBtn || selectBtn.style.display === 'none') return;
    const sel = window.getSelection();
    if (!sel || !sel.toString().trim()) removeSelectBtn();
  });
  on(document, 'mousedown', (e) => {
    if (selectBtn && selectBtn.style.display !== 'none' && !e.composedPath().includes(selectBtn)) removeSelectBtn();
  });

  // A whole title in quotes ("Dune", “Dune”) is still just the title.
  function stripWrappingQuotes(text) {
    const inner = text.replace(/^["'“”‘’«»„`]+/, '').replace(/["'“”‘’«»„`]+$/, '').trim();
    return inner.length >= 2 && !/["“”«»]/.test(inner) ? inner : text;
  }

  async function processTextSelection(rawText, x, y) {
    if (!activeApiKey()) {
      showErrorCard(x, y, missingKeyMessage());
      return;
    }
    const text = stripWrappingQuotes(rawText);
    const card = createCard(x, y);
    showLoading(card, 'Looking up "' + text + '" on ' + providerLabel() + '...');
    // A highlighted title can itself be letter-spaced styling (e.g. a
    // comment written as "A L I E N"), same as poster logos are.
    const query = collapseLetterSpacing(text);
    try {
      let movie = await searchMovieByQuery(query);
      if (!movie && query !== text) movie = await searchMovieByQuery(text);
      if (isCancelled(card)) return;
      if (movie) renderMovieCard(card, movie, query);
      else showManualInput(card, query, 'No ' + providerLabel() + ' match for "' + query + '". Try a different title:');
    } catch (err) {
      if (!isCancelled(card)) showLookupError(card, err, query);
    }
  }

  // ─── Scanning a poster ─────────────────────────────────
  function nextPaint() {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 150); // background tabs never paint
      requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
    });
  }

  // Hides everything CineLenz has drawn first. Otherwise its own yellow label
  // or card can end up in the picture and be read as part of the title.
  async function captureCleanScreenshot() {
    const ours = [overlay, scanBadge, selectBtn, ...document.querySelectorAll('.' + CARD_CLASS)].filter(Boolean);
    ours.forEach((el) => el.style.setProperty('visibility', 'hidden', 'important'));
    await nextPaint();
    try {
      return await sendMessage({ action: 'captureTab' });
    } finally {
      ours.forEach((el) => el.style.removeProperty('visibility'));
    }
  }

  async function processSelection(x, y, w, h) {
    const screenshot = await captureCleanScreenshot();
    const card = createCard(x + w + 12, y);
    if (screenshot.error) {
      showManualInput(card, '', screenshot.refresh ? REFRESH_MESSAGE : 'The screenshot failed (' + screenshot.error + '). Type the title instead:');
      return;
    }
    try {
      showLoading(card, 'Reading the poster...');
      const image = await cropScreenshot(screenshot.dataUrl, x, y, w, h);
      if (!isCancelled(card)) await identifyPoster(card, image, '');
    } catch (err) {
      if (!isCancelled(card)) showLookupError(card, err, '');
    }
  }

  // Right-click on a picture: the page's own description of it is tried first
  // (instant, and usually the exact title), then the picture itself is read.
  async function lookupPosterImage(srcUrl) {
    removeSelectBtn();
    const context = lastContext;
    const image = findImage(srcUrl, context);
    const x = context ? context.x + 12 : (window.innerWidth - 340) / 2;
    const y = context ? context.y : 80;
    if (!activeApiKey()) {
      showErrorCard(x, y, missingKeyMessage());
      return;
    }
    const card = createCard(x, y);
    const hint = titleFromDescription(image);
    try {
      if (hint) {
        showLoading(card, 'Looking up "' + hint + '"...', { getText: () => hint });
        const movie = await searchMovieByQuery(hint);
        if (isCancelled(card)) return;
        if (movie && titleSimilarity(splitYear(hint).title, movie.Title) >= 0.9) {
          renderMovieCard(card, movie, hint);
          return;
        }
      }
      showLoading(card, 'Opening the poster...', { getText: () => hint });
      const dataUrl = await loadPosterImage(srcUrl, image);
      if (!isCancelled(card)) await identifyPoster(card, dataUrl, hint);
    } catch (err) {
      if (!isCancelled(card)) showLookupError(card, err, hint);
    }
  }

  function findImage(srcUrl, context) {
    const matches = (img) => img.currentSrc === srcUrl || img.src === srcUrl;
    if (context) {
      const under = document.elementsFromPoint(context.x, context.y).find((el) => el.tagName === 'IMG' && matches(el));
      if (under) return under;
      if (context.target && context.target.tagName === 'IMG') return context.target;
    }
    return [...document.images].find(matches) || null;
  }

  // "Dune (2021) movie poster - IMDb" → "Dune (2021)". Returns '' when the
  // description is clearly not a title.
  function titleFromDescription(image) {
    if (!image) return '';
    const title = String(image.alt || image.title || '')
      .replace(/\s+/g, ' ')
      .replace(/\s[-|–—:]\s*(imdb|tmdb|the movie database|rotten tomatoes|netflix|prime video|jiohotstar|hotstar|wikipedia|youtube|justwatch|letterboxd)\b.*$/i, '')
      .replace(/\b(?:(?:official|original|theatrical|movie|film|series|tv|show|hd)\s+)*(?:poster|thumbnail|cover|key art|artwork|image)\b(?:\s+(?:for|of)\b)?/gi, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s\-–—:|,]+|[\s\-–—:|,]+$/g, '');
    if (title.length < 2 || title.length > 80 || title.split(' ').length > 12) return '';
    if (!/\p{L}|\d/u.test(title) || /\.(jpe?g|png|webp|gif|avif|svg)$/i.test(title)) return '';
    if (/^(photo|picture|pic|img|logo|banner|icon|profile|user|no|untitled|loading|play|(play|watch|book|view|read|see)( (now|more|trailer|details|tickets))|trailer)$/i.test(title)) return '';
    // "avatar" is what sites call profile photos; only a big picture is the film.
    if (/^avatar$/i.test(title) && Math.min(image.clientWidth, image.clientHeight) < 120) return '';
    return title;
  }

  async function loadPosterImage(srcUrl, image) {
    if (/^data:image\//i.test(srcUrl)) return srcUrl;
    let reason = '';
    if (/^https?:/i.test(srcUrl)) {
      const result = await sendMessage({ action: 'fetchImage', url: srcUrl });
      if (result.dataUrl) return result.dataUrl;
      reason = result.error || '';
    }
    // The site won't hand over the file: read it off the screen instead.
    const rect = image ? image.getBoundingClientRect() : null;
    if (rect) {
      const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
      const width = Math.min(window.innerWidth, rect.right) - left;
      const height = Math.min(window.innerHeight, rect.bottom) - top;
      if (width >= 30 && height >= 30) {
        const screenshot = await captureCleanScreenshot();
        if (screenshot.dataUrl) return cropScreenshot(screenshot.dataUrl, left, top, width, height);
        reason = screenshot.error || reason;
      }
    }
    throw new LookupError((reason || 'This picture could not be opened.') + ' Draw a box around it with ' + formatComboLabel(activationCombo) + ' instead.');
  }

  // Reads the title off a picture and looks it up. Shared by the drag-a-box
  // scan and the right-click menu.
  async function identifyPoster(card, image, hint) {
    let currentGuess = hint;
    let notice = '';
    const cancelOpts = { getText: () => currentGuess };
    const status = (message) => { if (!isCancelled(card)) showLoading(card, message, cancelOpts); };
    const search = { left: MAX_SCAN_REQUESTS, stopped: () => isCancelled(card) };
    const matching = 'Matching possible titles against ' + providerLabel() + '...';

    // Gemini path: a vision model reads the poster directly, so it handles
    // stylized/curvy/3D movie-logo typography that trips up classic OCR. Tried
    // first when configured; falls through to the offline OCR below if it
    // errors out or can't find a match.
    if (ocrEngine === 'gemini' && geminiApiKey) {
      status('Reading poster with Gemini...');
      // A tight title crop can be genuinely tiny in raw pixels, which starves a
      // vision model of detail. Scale small crops up before sending.
      const geminiImage = await upscaleForGemini(image);
      if (isCancelled(card)) return;
      const result = await sendMessage({ action: 'geminiOcr', imageDataUrl: geminiImage, apiKey: geminiApiKey, model: geminiModel });
      if (isCancelled(card)) return;
      notice = result.error
        ? result.error + ' The poster was read offline instead.'
        : (result.notice || '');

      if (result.guesses && result.guesses.length) {
        currentGuess = cleanText(result.guesses[0]);
        // Try each ranked guess in turn: the top guess on a hard 3D font is
        // often close-but-not-exact.
        const candidates = mergeCandidates(...result.guesses.map((guess) => extractTitleCandidates(cleanText(guess))));
        status(matching);
        const match = await searchMovieCandidates(candidates, search);
        if (isCancelled(card)) return;
        if (match) {
          renderMovieCard(card, match.movie, match.query, notice);
          return;
        }
      }
    }

    status('Preparing the poster for offline reading...');
    const images = await createOcrImages(image);
    if (isCancelled(card)) return;

    status('Loading the offline reader...');
    const ready = await sendMessage({ action: 'ensureOcrReady' });
    if (isCancelled(card)) return;
    if (ready.error) throw new LookupError(ready.refresh ? REFRESH_MESSAGE : 'The offline reader did not start (' + ready.error + ').');

    // Offline OCR, split into a fast tier and a thorough fallback tier. Most
    // posters have one clean, well-lit title line and get matched from the fast
    // tier alone; the thorough one covers stacked multi-line titles, inverted
    // contrast and other harder cases.
    const { fast, thorough } = buildOcrAttempts(images);
    const totalPasses = fast.length + thorough.length;
    const acc = createCandidateAccumulator();
    let candidates = [];
    for (const [tier, offset] of [[fast, 0], [thorough, fast.length]]) {
      acc.addReadings(await runOcrPasses(tier, (message) => {
        currentGuess = acc.getBestText() || currentGuess;
        status(message);
      }, offset, totalPasses, card));
      if (isCancelled(card)) return;
      candidates = acc.getCandidates();
      currentGuess = acc.getBestText() || currentGuess;
      if (!candidates.length) continue;

      status(matching);
      const match = await searchMovieCandidates(candidates, search);
      if (isCancelled(card)) return;
      if (match) {
        renderMovieCard(card, match.movie, match.query, notice);
        return;
      }
    }

    if (candidates.length) {
      showManualInput(card, candidates[0], 'No ' + providerLabel() + ' match was found. Try a different title:', notice);
    } else {
      showManualInput(card, hint, 'No title text was found. Try selecting just the title area, or type it:', notice);
    }
  }

  // ─── Helper: Send message to background script ─────────
  function sendMessage(msg) {
    return new Promise((resolve) => {
      if (!extensionAlive()) { resolve({ error: REFRESH_MESSAGE, refresh: true }); return; }
      try {
        chrome.runtime.sendMessage(msg, (response) => {
          if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
          else resolve(response || {});
        });
      } catch {
        resolve({ error: REFRESH_MESSAGE, refresh: true });
      }
    });
  }

  // PP-OCR finds the text regions itself, so it prefers natural-looking
  // pixels over hard binarisation. Tier 1 ("fast"): the plain upscaled crop
  // and a contrast-stretched copy — enough for most posters. Tier 2
  // ("thorough"): binarised variants (bright-on-dark and dark-on-light),
  // only run if tier 1 doesn't produce a confident match.
  function buildOcrAttempts(images) {
    return {
      fast: [
        { image: images.original },
        { image: images.enhanced }
      ],
      thorough: [
        { image: images.adaptiveLight },  // bright/white strokes on a dark patch
        { image: images.adaptiveDark }    // dark strokes on a lighter patch
      ]
    };
  }

  // Backstop for a stalled engine: resolve with an error instead of waiting forever.
  function withTimeout(promise, ms, message) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ error: message, timedOut: true }), ms);
      promise.then((value) => { clearTimeout(timer); resolve(value); });
    });
  }

  async function runOcrPasses(attempts, setStatus, passOffset, totalPasses, card) {
    const readings = [];
    let lastError = '';
    for (let index = 0; index < attempts.length; index += 1) {
      if (card && isCancelled(card)) break; // user hit stop — don't keep grinding or re-render over the manual box
      const attempt = attempts[index];
      setStatus(`Reading poster text (pass ${passOffset + index + 1} of ${totalPasses})...`);
      const result = await withTimeout(sendMessage({
        action: 'ocrRecognize',
        imageDataUrl: attempt.image
      }), 30000, 'The OCR engine did not respond in time.');
      if (card && isCancelled(card)) break;
      if (result && result.error) {
        console.warn('[CineLenz] OCR pass failed:', result.error);
        lastError = result.error;
        if (result.timedOut) break; // a stalled engine won't answer the next pass either
        continue; // fall through to remaining passes
      }
      const text = cleanOcrText((result && result.text) || '');
      if (text) readings.push({ text, confidence: Number(result.confidence) || 0 });
    }
    // Every pass failed: say why, rather than pretending nothing was found.
    if (!readings.length && lastError && !(card && isCancelled(card))) throw new LookupError('The poster could not be read (' + lastError + ').');
    return readings;
  }

  // Accumulates scored candidates across tiers so tier 2 (if it runs)
  // builds on tier 1's readings instead of starting over.
  function createCandidateAccumulator() {
    const candidateScores = new Map();
    const allReadings = [];
    return {
      addReadings(readings) {
        allReadings.push(...readings);
        readings.forEach(({ text, confidence }) => {
          // Use the *scored* variant here (not extractTitleCandidates), which
          // still carries each candidate's line-joining bonus. Dropping that
          // bonus (as a plain scoreTitleCandidate() recompute would) let a
          // short, high-confidence single line — e.g. a poster's big stylized
          // first word — regularly outrank the correctly-joined multi-line
          // title once results from several OCR passes were merged.
          extractTitleCandidatesScored(text).forEach(({ candidate, score: baseScore }) => {
            const key = normalizeTitle(candidate);
            const score = baseScore + (confidence * 0.35);
            if (!candidateScores.has(key) || candidateScores.get(key).score < score) {
              candidateScores.set(key, { candidate, score });
            }
          });
        });
      },
      getCandidates() {
        return [...candidateScores.values()]
          .sort((a, b) => b.score - a.score)
          .slice(0, 12)
          .map(({ candidate }) => candidate);
      },
      getBestText() {
        const best = [...allReadings].sort((a, b) => b.confidence - a.confidence)[0];
        return best ? best.text : '';
      }
    };
  }

  async function createOcrImages(dataUrl) {
    const image = await loadImage(dataUrl);
    const longestSide = Math.max(image.naturalWidth, image.naturalHeight);
    if (!longestSide) throw new LookupError('This picture is empty.');
    // Small selections (a tight crop around small poster lettering) need a
    // much bigger upscale than large ones to give the OCR engine enough pixel
    // height per character. Full-size poster files are scaled down to the same
    // size, so they don't balloon in memory or freeze the page.
    const targetLongestSide = 2200;
    const scale = Math.min(8, targetLongestSide / longestSide);
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const original = document.createElement('canvas');
    original.width = width;
    original.height = height;
    const originalContext = original.getContext('2d', { willReadFrequently: true });
    originalContext.imageSmoothingEnabled = true;
    originalContext.imageSmoothingQuality = 'high';
    originalContext.drawImage(image, 0, 0, width, height);

    const source = originalContext.getImageData(0, 0, width, height);
    const total = width * height;
    const gray = new Float32Array(total);
    const histogram = new Uint32Array(256);
    for (let pixel = 0, i = 0; pixel < source.data.length; pixel += 4, i += 1) {
      const luminance = (source.data[pixel] * 0.299) + (source.data[pixel + 1] * 0.587) + (source.data[pixel + 2] * 0.114);
      gray[i] = luminance;
      histogram[Math.round(luminance)] += 1;
    }
    const low = histogramPercentile(histogram, 0.02, total);
    const high = histogramPercentile(histogram, 0.98, total);

    // Local-mean (adaptive) threshold via an integral image, so gradient /
    // beveled / embossed "3D" poster lettering — where lighting varies
    // across a single letter — doesn't get lost the way a single global
    // threshold loses it. Two polarities are produced since posters use
    // both dark text on a light patch and light/bright text on a dark
    // background about equally often.
    const integral = buildIntegralImage(gray, width, height);
    const windowRadius = Math.max(10, Math.min(45, Math.round(Math.min(width, height) / 14)));
    const adaptiveOffset = 8;

    const enhanced = document.createElement('canvas');
    const adaptiveDark = document.createElement('canvas');
    const adaptiveLight = document.createElement('canvas');
    enhanced.width = adaptiveDark.width = adaptiveLight.width = width;
    enhanced.height = adaptiveDark.height = adaptiveLight.height = height;
    const enhancedImage = new ImageData(width, height);
    const adaptiveDarkImage = new ImageData(width, height);
    const adaptiveLightImage = new ImageData(width, height);

    for (let y = 0, i = 0, pixel = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1, i += 1, pixel += 4) {
        const luminance = gray[i];
        const contrast = Math.max(0, Math.min(255, Math.round(((luminance - low) * 255) / Math.max(1, high - low))));
        const localMean = boxMean(integral, width, height, x, y, windowRadius);
        const isDarkText = luminance < localMean - adaptiveOffset;   // dark strokes on a lighter patch
        const isLightText = luminance > localMean + adaptiveOffset;  // bright/white strokes on a darker patch
        const darkOut = isDarkText ? 0 : 255;
        const lightOut = isLightText ? 0 : 255; // normalized to dark-text-on-light

        enhancedImage.data[pixel] = enhancedImage.data[pixel + 1] = enhancedImage.data[pixel + 2] = contrast;
        enhancedImage.data[pixel + 3] = 255;
        adaptiveDarkImage.data[pixel] = adaptiveDarkImage.data[pixel + 1] = adaptiveDarkImage.data[pixel + 2] = darkOut;
        adaptiveDarkImage.data[pixel + 3] = 255;
        adaptiveLightImage.data[pixel] = adaptiveLightImage.data[pixel + 1] = adaptiveLightImage.data[pixel + 2] = lightOut;
        adaptiveLightImage.data[pixel + 3] = 255;
      }
    }
    enhanced.getContext('2d').putImageData(enhancedImage, 0, 0);
    adaptiveDark.getContext('2d').putImageData(adaptiveDarkImage, 0, 0);
    adaptiveLight.getContext('2d').putImageData(adaptiveLightImage, 0, 0);
    return {
      original: original.toDataURL('image/png'),
      enhanced: enhanced.toDataURL('image/png'),
      adaptiveDark: adaptiveDark.toDataURL('image/png'),
      adaptiveLight: adaptiveLight.toDataURL('image/png')
    };
  }

  // Summed-area table for O(1) local window-mean lookups.
  function buildIntegralImage(gray, width, height) {
    const integral = new Float64Array((width + 1) * (height + 1));
    const stride = width + 1;
    for (let y = 0; y < height; y += 1) {
      let rowSum = 0;
      for (let x = 0; x < width; x += 1) {
        rowSum += gray[(y * width) + x];
        integral[((y + 1) * stride) + (x + 1)] = integral[(y * stride) + (x + 1)] + rowSum;
      }
    }
    return integral;
  }

  function boxMean(integral, width, height, x, y, radius) {
    const stride = width + 1;
    const x0 = Math.max(0, x - radius);
    const x1 = Math.min(width - 1, x + radius);
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    const area = (x1 - x0 + 1) * (y1 - y0 + 1);
    const sum = integral[((y1 + 1) * stride) + (x1 + 1)]
      - integral[(y0 * stride) + (x1 + 1)]
      - integral[((y1 + 1) * stride) + x0]
      + integral[(y0 * stride) + x0];
    return sum / area;
  }

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Failed to prepare the selected image for OCR.'));
      image.src = dataUrl;
    });
  }

  function histogramPercentile(histogram, percentile, total) {
    const target = total * percentile;
    let count = 0;
    for (let value = 0; value < histogram.length; value += 1) {
      count += histogram[value];
      if (count >= target) return value;
    }
    return 255;
  }

  // ─── Crop Screenshot to Selection ──────────────────────
  async function cropScreenshot(dataUrl, x, y, w, h) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        // captureVisibleTab dimensions are not always devicePixelRatio at
        // browser zoom. Derive the mapping from the actual screenshot.
        const scaleX = img.naturalWidth / window.innerWidth;
        const scaleY = img.naturalHeight / window.innerHeight;
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w * scaleX));
        canvas.height = Math.max(1, Math.round(h * scaleY));
        const ctx = canvas.getContext('2d');
        ctx.drawImage(
          img,
          Math.round(x * scaleX), Math.round(y * scaleY),
          Math.round(w * scaleX), Math.round(h * scaleY),
          0, 0, canvas.width, canvas.height
        );
        resolve(canvas.toDataURL('image/png'));
      };
      img.onerror = () => reject(new Error('Failed to load screenshot'));
      img.src = dataUrl;
    });
  }

  // Small, tight poster-title crops can be genuinely tiny in raw pixels
  // (a drag-selection might only be ~150x40px), which starves a vision
  // model's image tokenizer of detail on decorative/curvy/3D letterforms.
  // This scales small crops up to a minimum useful size before sending to
  // Gemini; it never shrinks an already-large crop, so it doesn't add
  // meaningful cost/latency for normal-sized selections.
  async function upscaleForGemini(dataUrl, minSize = 768) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const longest = Math.max(img.naturalWidth, img.naturalHeight);
        const scale = Math.max(1, minSize / longest);
        if (scale === 1) {
          resolve(dataUrl);
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/png'));
      };
      img.onerror = () => reject(new Error('Failed to prepare image for Gemini.'));
      img.src = dataUrl;
    });
  }

  // ─── Clean OCR text ────────────────────────────────────
  function cleanOcrText(text) {
    return text
      .replace(/\r/g, '')
      .replace(/[^\p{L}\p{N}\s&:'!.,?\-]/gu, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function cleanText(text) {
    return cleanOcrText(text).replace(/\s+/g, ' ').trim();
  }

  function normalizeTitle(value) {
    return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  // Poster logos frequently spread a title into individually-spaced
  // letters for stylistic effect (e.g. "A L I E N", "S E V E N"). OCR reads
  // that faithfully as separate single-character tokens, which then never
  // matches the real title during search. This collapses runs of 2+
  // consecutive single-letter tokens back into one word, while leaving
  // normal multi-letter words (and genuine lone single-letter words, which
  // are too ambiguous to safely merge) untouched.
  function collapseLetterSpacing(line) {
    const tokens = line.split(/\s+/).filter(Boolean);
    const result = [];
    let i = 0;
    while (i < tokens.length) {
      if (tokens[i].length === 1 && /\p{L}/u.test(tokens[i])) {
        const run = [];
        let j = i;
        while (j < tokens.length && tokens[j].length === 1 && /\p{L}/u.test(tokens[j])) {
          run.push(tokens[j]);
          j += 1;
        }
        if (run.length >= 2) {
          result.push(run.join(''));
        } else {
          result.push(...run);
        }
        i = j;
      } else {
        result.push(tokens[i]);
        i += 1;
      }
    }
    return result.join(' ');
  }

  // Returns candidates with their final (base score + line-join bonus)
  // preserved, so callers merging results across multiple OCR passes don't
  // have to re-derive — and lose — the whole-title bonus.
  function extractTitleCandidatesScored(text) {
    const lines = cleanOcrText(text)
      .split(/\n+/)
      .map((line) => line.trim())
      .filter((line) => /\p{L}/u.test(line));
    // Collapsed variants are used for the actual matching attempts (a
    // letter-spaced line only makes sense as its joined word); the raw
    // lines are still tried too, in case a line was never actually
    // letter-spaced and collapsing it would be wrong (e.g. real initials).
    const collapsedLines = lines.map(collapseLetterSpacing);
    const candidates = new Map(); // key -> { candidate, score }
    const addCandidate = (value, bonus = 0) => {
      const candidate = cleanText(value);
      if (candidate.length < 2 || candidate.length > 90 || !/\p{L}/u.test(candidate)) return;
      const key = normalizeTitle(candidate);
      if (!key) return;
      const score = scoreTitleCandidate(candidate) + bonus;
      const existing = candidates.get(key);
      if (!existing || existing.score < score) candidates.set(key, { candidate, score });
    };

    lines.forEach((line, index) => {
      addCandidate(line);
      const collapsed = collapsedLines[index];
      // Favor the collapsed reading when it actually changed something —
      // it's almost always the real title once letters were de-spaced.
      if (collapsed !== line) addCandidate(collapsed, 10);
    });
    for (let start = 0; start < collapsedLines.length; start += 1) {
      for (let size = 2; size <= 4 && start + size <= collapsedLines.length; size += 1) {
        // Reassembling 2-4 poster lines onto a single line, in reading
        // order, with normal spacing — this is usually how a multi-line
        // title actually reads, so it's weighted above lone fragments.
        const coversWholeBlock = size === collapsedLines.length;
        addCandidate(collapsedLines.slice(start, start + size).join(' '), coversWholeBlock ? 16 : 8);
      }
    }
    addCandidate(collapsedLines.join(' '), collapsedLines.length >= 2 ? 16 : 0); // every detected line, joined onto one line
    addCandidate(text, lines.length >= 2 ? 16 : 0);
    return [...candidates.values()]
      .sort((left, right) => right.score - left.score)
      .slice(0, 12);
  }

  function extractTitleCandidates(text) {
    return extractTitleCandidatesScored(text).map(({ candidate }) => candidate);
  }

  function scoreTitleCandidate(candidate) {
    const normalized = normalizeTitle(candidate);
    const words = normalized.split(' ').filter(Boolean);
    const letters = (candidate.match(/\p{L}/gu) || []).length;
    const uppercase = (candidate.match(/\p{Lu}/gu) || []).length;
    const marketing = /coming soon|only in theaters|only in cinemas|this summer|this fall|rated r|rated pg|www |instagram|facebook|from the director|experience it|official trailer|watch now/i.test(candidate);
    let score = 18 + Math.min(25, letters) - (Math.abs(candidate.length - 22) * 0.12);
    // Many real titles run 2 lines (subtitle/tagline split), so don't
    // punish moderate word counts — only clearly-too-long OCR noise.
    score += words.length <= 4 ? 10 : words.length <= 8 ? 5 : words.length <= 11 ? -4 : -16;
    if (uppercase / Math.max(1, letters) > 0.62) score += 7;
    if (marketing) score -= 35;
    if (/\d{4}/.test(candidate)) score -= 4;
    return score;
  }

  function mergeCandidates(...candidateLists) {
    const unique = new Map();
    candidateLists.flat().forEach((candidate) => {
      const key = normalizeTitle(candidate);
      if (key && !unique.has(key)) unique.set(key, candidate);
    });
    return [...unique.values()]
      .sort((left, right) => scoreTitleCandidate(right) - scoreTitleCandidate(left))
      .slice(0, 12);
  }

  // ─── Movie Data Providers (OMDb / TMDB) ────────────────
  // dataSource decides which one finds the title. Both are normalized to the
  // same movie shape so the rest of the UI doesn't need to care which one
  // answered. The other one, when its key is set, only adds extras.

  // A failure worth explaining in the card, already worded for the user.
  class LookupError extends Error {}

  const MAX_SCAN_REQUESTS = 14; // most database requests one poster scan may use
  const CACHE_LIMIT = 200;
  const responseCache = new Map(); // address → answer, so repeats cost nothing

  // `search` is optional: { left, stopped() } caps a scan and stops it early.
  // Returns null when the scan has no requests left or was stopped.
  async function fetchJson(url, provider, search) {
    if (search && search.stopped()) return null;
    if (responseCache.has(url)) return responseCache.get(url);
    if (search) {
      if (search.left <= 0) return null;
      search.left -= 1;
    }
    let res;
    try {
      res = await fetch(url, { referrerPolicy: 'no-referrer', credentials: 'omit' });
    } catch {
      throw new LookupError(provider + ' could not be reached. Check your internet connection and try again.');
    }
    let data = null;
    try { data = await res.json(); } catch { /* handled below */ }
    const detail = String((data && (data.Error || data.status_message)) || '');
    if (res.status === 429 || /limit reached/i.test(detail)) {
      throw new LookupError(provider === 'OMDb'
        ? 'Your OMDb daily limit is used up. Try again tomorrow, or switch to TMDB in CineLenz settings.'
        : provider + ' is getting too many requests. Wait a minute and try again.');
    }
    if (res.status === 401 || /api key/i.test(detail)) {
      throw new LookupError(provider + ' did not accept your API key. Check it in CineLenz settings.'
        + (provider === 'OMDb' ? ' If the key is new, open the activation link OMDb emailed you.' : ''));
    }
    if (!data || res.status >= 500) throw new LookupError(provider + ' is not responding right now. Try again in a minute.');
    if (responseCache.size >= CACHE_LIMIT) responseCache.delete(responseCache.keys().next().value);
    responseCache.set(url, data);
    return data;
  }

  function omdb(params, search) {
    return fetchJson('https://www.omdbapi.com/?' + new URLSearchParams({ ...params, apikey: apiKey }), 'OMDb', search);
  }

  function tmdb(path, params, search) {
    return fetchJson('https://api.themoviedb.org/3' + path + '?' + new URLSearchParams({ ...params, api_key: tmdbApiKey }), 'TMDB', search);
  }

  // OMDb also lists games and single episodes, which have no place here.
  function isOmdbTitle(m) {
    return !!m && m.Response !== 'False' && !!m.Title && (!m.Type || m.Type === 'movie' || m.Type === 'series');
  }

  function omdbScores(m) {
    const ratings = Array.isArray(m.Ratings) ? m.Ratings : [];
    const from = (source) => (ratings.find((r) => r.Source === source) || {}).Value;
    const scores = [];
    if (from('Rotten Tomatoes')) scores.push({ label: 'Rotten Tomatoes', value: from('Rotten Tomatoes') });
    const metacritic = from('Metacritic') || (/^\d+$/.test(m.Metascore || '') ? m.Metascore : '');
    if (metacritic) scores.push({ label: 'Metacritic', value: metacritic.replace(/\/100$/, '') });
    return scores;
  }

  function normalizeOmdbMovie(m) {
    return {
      Title: m.Title,
      Poster: m.Poster,
      imdbRating: m.imdbRating,
      ratingSourceLabel: 'IMDb',
      scores: omdbScores(m),
      Year: m.Year,
      Runtime: m.Runtime,
      Genre: m.Genre,
      Plot: m.Plot,
      imdbID: m.imdbID,
      Type: m.Type,
      imdbVotes: m.imdbVotes,
      Response: 'True',
      detailUrl: 'https://www.imdb.com/title/' + m.imdbID + '/',
      linkLabel: 'View on IMDb'
    };
  }

  const TMDB_IMG_BASE = 'https://image.tmdb.org/t/p/w500';
  const TMDB_EXTRAS = 'external_ids,videos,watch/providers';

  // Composite ids ("tv-1399" / "movie-603") let a single id value carry
  // which TMDB collection it came from, since movie and TV ids are separate
  // numeric namespaces and can collide.
  function tmdbCompositeId(mediaType, id) {
    return (mediaType === 'tv' ? 'tv' : 'movie') + '-' + id;
  }

  function parseTmdbCompositeId(compositeId) {
    const str = String(compositeId);
    const idx = str.indexOf('-');
    if (idx === -1) return { mediaType: 'movie', id: str };
    const mediaType = str.slice(0, idx);
    return { mediaType: mediaType === 'tv' ? 'tv' : 'movie', id: str.slice(idx + 1) };
  }

  // Normalizes both TMDB movie results and TMDB TV/web-series results into
  // the same shape the rest of the UI expects.
  function normalizeTmdbItem(m, mediaType) {
    const isTv = mediaType === 'tv';
    const title = isTv ? (m.name || m.original_name || 'Unknown') : (m.title || m.original_title || 'Unknown');
    const startYear = ((isTv ? m.first_air_date : m.release_date) || '').slice(0, 4);
    const endYear = (isTv ? (m.last_air_date || '').slice(0, 4) : '');
    const year = startYear
      ? (isTv && endYear && endYear !== startYear ? (startYear + '–' + endYear) : startYear)
      : 'N/A';
    const genreNames = Array.isArray(m.genres) ? m.genres.map((g) => g.name) : [];
    const imdbId = String(m.imdb_id || (m.external_ids && m.external_ids.imdb_id) || '');
    const hasImdbId = imdbId.startsWith('tt');
    let runtime = 'N/A';
    if (isTv) {
      const epRuntimes = Array.isArray(m.episode_run_time) ? m.episode_run_time : [];
      if (epRuntimes.length) runtime = epRuntimes[0] + ' min/ep';
    } else if (m.runtime) {
      runtime = m.runtime + ' min';
    }
    return {
      Title: title,
      Poster: m.poster_path ? (TMDB_IMG_BASE + m.poster_path) : 'N/A',
      imdbRating: typeof m.vote_average === 'number' && m.vote_average > 0 ? m.vote_average.toFixed(1) : 'N/A',
      ratingSourceLabel: 'TMDB',
      scores: [],
      Year: year,
      Runtime: runtime,
      Genre: genreNames.length ? genreNames.join(', ') : 'N/A',
      Plot: m.overview || 'No plot available.',
      imdbID: hasImdbId ? imdbId : ('tmdb-' + m.id),
      tmdbId: m.id,
      tmdbMediaType: isTv ? 'tv' : 'movie',
      tmdbDetails: m,
      Type: isTv ? 'series' : 'movie',
      imdbVotes: typeof m.vote_count === 'number' ? m.vote_count.toLocaleString() : 'N/A',
      Response: 'True',
      detailUrl: hasImdbId ? ('https://www.imdb.com/title/' + imdbId + '/') : ('https://www.themoviedb.org/' + (isTv ? 'tv' : 'movie') + '/' + m.id),
      linkLabel: hasImdbId ? 'View on IMDb' : 'View on TMDB'
    };
  }

  function movieProviderId(movie) {
    return dataSource === 'tmdb' ? tmdbCompositeId(movie.tmdbMediaType || 'movie', movie.tmdbId) : movie.imdbID;
  }

  // /search/multi covers movies *and* TV/web series in one call (filtering
  // out the "person" results it also returns).
  async function tmdbSearchRaw(query, search) {
    const data = await tmdb('/search/multi', { query }, search);
    const results = (data && Array.isArray(data.results)) ? data.results : [];
    return results.filter((r) => r.media_type === 'movie' || r.media_type === 'tv');
  }

  function tmdbResultTitle(m) {
    return m.title || m.name || m.original_title || m.original_name || '';
  }

  function tmdbResultYear(m) {
    return String((m.media_type === 'tv' ? m.first_air_date : m.release_date) || '').slice(0, 4);
  }

  function tmdbDetails(id, mediaType, search) {
    return tmdb('/' + (mediaType === 'tv' ? 'tv' : 'movie') + '/' + id, { append_to_response: TMDB_EXTRAS }, search);
  }

  async function tmdbFetchById(id, mediaType = 'movie', search) {
    const data = await tmdbDetails(id, mediaType, search);
    return data && data.success !== false && data.id ? normalizeTmdbItem(data, mediaType) : null;
  }

  async function omdbFetchById(id, search) {
    const data = await omdb({ i: id, plot: 'short' }, search);
    return data && data.Response === 'True' ? normalizeOmdbMovie(data) : null;
  }

  async function fetchMovieById(id) {
    try {
      if (dataSource !== 'tmdb') return await omdbFetchById(id);
      const { mediaType, id: tmdbId } = parseTmdbCompositeId(id);
      return await tmdbFetchById(tmdbId, mediaType);
    } catch {
      return null;
    }
  }

  // ─── Matching text read off a poster ───────────────────
  const COMMON_WORDS = new Set(('a an the and or of in on at to by for from with is it its as this that all new now one two '
    + 'part season series film movie only coming soon').split(' '));

  // Scraps such as "THE" or "IN" turn up in almost every title, so they only
  // count when they are the whole title ("It", "Us").
  function isWeakQuery(query) {
    const words = normalizeTitle(query).split(' ').filter(Boolean);
    return words.join('').length <= 3 || words.every((word) => COMMON_WORDS.has(word));
  }

  function isGoodMatch(query, title, needed) {
    return titleSimilarity(query, title) >= (isWeakQuery(query) ? 0.99 : needed);
  }

  async function searchMovieCandidates(candidates, search) {
    const strong = candidates.filter((query) => !isWeakQuery(query));
    const ordered = [...strong, ...candidates.filter(isWeakQuery)].slice(0, 6);
    return dataSource === 'tmdb' ? tmdbSearchCandidates(ordered, search) : omdbSearchCandidates(ordered, search);
  }

  async function omdbSearchCandidates(candidates, search) {
    for (const [index, query] of candidates.entries()) {
      const direct = await omdb({ t: query, plot: 'short' }, search);
      if (isOmdbTitle(direct) && isGoodMatch(query, direct.Title, 0.58)) {
        return { movie: normalizeOmdbMovie(direct), query };
      }
      // The wider search costs an extra request, so only the likeliest readings get it.
      if (index > 2 || isWeakQuery(query)) continue;
      const wider = await omdb({ s: query }, search);
      const closest = closestTitle(query, ((wider && wider.Search) || []).filter(isOmdbTitle), (m) => m.Title);
      if (!closest || !isGoodMatch(query, closest.Title, 0.7)) continue;
      const movie = await omdbFetchById(closest.imdbID, search);
      if (movie) return { movie, query };
    }
    return null;
  }

  async function tmdbSearchCandidates(candidates, search) {
    for (const query of candidates) {
      const closest = closestTitle(query, await tmdbSearchRaw(query, search), tmdbResultTitle);
      if (!closest || !isGoodMatch(query, tmdbResultTitle(closest), 0.6)) continue;
      const movie = await tmdbFetchById(closest.id, closest.media_type, search);
      if (movie) return { movie, query };
    }
    return null;
  }

  // The best-matching entry; the database's own order breaks ties.
  function closestTitle(query, list, titleOf) {
    return list
      .map((item) => ({ item, similarity: titleSimilarity(query, titleOf(item)) }))
      .sort((left, right) => right.similarity - left.similarity)
      .map(({ item }) => item)[0] || null;
  }

  // 1 = same title, 0 = nothing in common.
  function titleSimilarity(query, title) {
    const normQuery = normalizeTitle(query);
    const normTitle = normalizeTitle(title);
    let queryWords = new Set(normQuery.split(' ').filter((word) => word.length > 1));
    let titleWords = new Set(normTitle.split(' ').filter((word) => word.length > 1));
    // Fall back to unfiltered words rather than a hard 0 when everything
    // was a single character (e.g. a residual letter-spaced fragment, or a
    // genuinely one-letter title).
    if (!queryWords.size) queryWords = new Set(normQuery.split(' ').filter(Boolean));
    if (!titleWords.size) titleWords = new Set(normTitle.split(' ').filter(Boolean));
    if (!queryWords.size || !titleWords.size) return 0;
    let shared = 0;
    queryWords.forEach((word) => { if (titleWords.has(word)) shared += 1; });
    const wordScore = shared / Math.max(queryWords.size, titleWords.size);
    const compactQuery = normQuery.replace(/ /g, '');
    const compactTitle = normTitle.replace(/ /g, '');
    if (compactQuery === compactTitle) return 1;
    // One inside the other ("AVENGERS" / "The Avengers") counts by how much of
    // the longer one it covers, so a short scrap can't pass for a whole title.
    if (compactQuery.includes(compactTitle) || compactTitle.includes(compactQuery)) {
      const covered = Math.min(compactQuery.length, compactTitle.length) / Math.max(compactQuery.length, compactTitle.length);
      return Math.max(wordScore, 0.35 + (0.6 * covered));
    }
    return wordScore;
  }

  // ─── Looking up a title someone typed or selected ──────
  // "Dune (2021)" → { title: 'Dune', year: '2021' }
  function splitYear(query) {
    const match = /^(.+?)[\s,]*[([]?\b((?:19|20)\d{2})(?:\s*[–-]\s*(?:\d{4})?)?[)\]]?$/.exec(query.trim());
    return match && match[1].trim() ? { title: match[1].trim(), year: match[2] } : { title: query, year: '' };
  }

  async function searchMovieByQuery(query) {
    return dataSource === 'tmdb' ? tmdbSearchByQuery(query) : omdbSearchByQuery(query);
  }

  async function omdbSearchByQuery(query) {
    // The full text goes first: the number may belong to the title ("Blade Runner 2049").
    const { title, year } = splitYear(query);
    const direct = await omdb({ t: query, plot: 'short' });
    if (isOmdbTitle(direct)) return normalizeOmdbMovie(direct);
    if (year) {
      const dated = await omdb({ t: title, y: year, plot: 'short' });
      if (isOmdbTitle(dated)) return normalizeOmdbMovie(dated);
    }
    const wider = await omdb({ s: title });
    const closest = closestTitle(title, ((wider && wider.Search) || []).filter(isOmdbTitle), (m) => m.Title);
    return closest ? omdbFetchById(closest.imdbID) : null;
  }

  async function tmdbSearchByQuery(query) {
    let results = await tmdbSearchRaw(query);
    const { title, year } = splitYear(query);
    if (!results.length && year) {
      results = await tmdbSearchRaw(title);
      const sameYear = results.filter((m) => tmdbResultYear(m) === year);
      if (sameYear.length) results = sameYear;
    }
    return results.length ? tmdbFetchById(results[0].id, results[0].media_type) : null;
  }

  // ─── Same title, other years ───────────────────────────
  async function findAlternateYears(movie) {
    if (!movie.Title) return [];
    try {
      const baseKey = normalizeTitle(movie.Title);
      let entries;
      if (dataSource === 'tmdb') {
        entries = (await tmdbSearchRaw(movie.Title))
          .filter((m) => m.media_type === (movie.tmdbMediaType || 'movie')) // remakes keep the same media type
          .map((m) => ({ id: tmdbCompositeId(m.media_type, m.id), Title: tmdbResultTitle(m), Year: tmdbResultYear(m) || 'N/A' }));
      } else {
        const data = await omdb({ s: movie.Title });
        entries = ((data && data.Search) || []).filter(isOmdbTitle).map((m) => ({ id: m.imdbID, Title: m.Title, Year: m.Year }));
      }
      const unique = new Map();
      entries.forEach((entry) => {
        if (normalizeTitle(entry.Title) === baseKey && !unique.has(entry.id)) unique.set(entry.id, entry);
      });
      return [...unique.values()].sort((a, b) => parseYear(a.Year) - parseYear(b.Year));
    } catch {
      return [];
    }
  }

  // ─── Extras: more scores, trailer, where to watch ──────
  const COUNTRY_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });

  // TMDB's record for a film found on OMDb, matched by its IMDb number so it is
  // always the same film.
  async function tmdbRecordFor(movie) {
    if (movie.tmdbDetails) return movie.tmdbDetails;
    if (!tmdbApiKey || !/^tt\d+$/.test(movie.imdbID || '')) return null;
    const found = await tmdb('/find/' + movie.imdbID, { external_source: 'imdb_id' });
    const film = ((found && found.movie_results) || [])[0];
    const show = ((found && found.tv_results) || [])[0];
    if (!film && !show) return null;
    return tmdbDetails((film || show).id, film ? 'movie' : 'tv');
  }

  function trailerUrl(record) {
    const videos = ((record && record.videos && record.videos.results) || [])
      .filter((v) => v.site === 'YouTube' && /^[\w-]{6,20}$/.test(v.key || '') && (v.type === 'Trailer' || v.type === 'Teaser'))
      .sort((a, b) => (b.type === 'Trailer') - (a.type === 'Trailer') || (!!b.official) - (!!a.official));
    return videos.length ? 'https://www.youtube.com/watch?v=' + videos[0].key : '';
  }

  function watchOptions(record) {
    if (watchCountry === 'off') return null;
    const providers = record && record['watch/providers'];
    const local = providers && providers.results && providers.results[watchCountry];
    if (!local) return null;
    // "Netflix Standard with Ads" and "Netflix" are one service to a viewer.
    const names = (list) => {
      const seen = new Map();
      (list || []).forEach((p) => {
        const name = String(p.provider_name || '').replace(/\s+(?:(?:standard|basic|premium)\s+)?with ads$/i, '').trim();
        if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
      });
      return [...seen.values()];
    };
    const rows = [
      { label: 'Stream', names: names(local.flatrate) },
      { label: 'Free', names: names([...(local.free || []), ...(local.ads || [])]) },
      { label: 'Rent', names: names(local.rent) },
      { label: 'Buy', names: names(local.buy) }
    ].filter((row) => row.names.length);
    // Renting and buying usually list the same shops: show them once.
    const rent = rows.find((row) => row.label === 'Rent');
    const buy = rows.find((row) => row.label === 'Buy');
    if (rent && buy && rent.names.join() === buy.names.join()) {
      rent.label = 'Rent or buy';
      rows.splice(rows.indexOf(buy), 1);
    }
    return rows.length ? { rows, link: safeExternalUrl(local.link, ['www.themoviedb.org', 'themoviedb.org']) } : null;
  }

  async function loadExtras(card, movie, signal) {
    try {
      const record = await tmdbRecordFor(movie);
      if (signal.aborted) return;
      const trailer = trailerUrl(record);
      if (trailer) card.querySelector('.imdb-lens-trailer').href = trailer;
      showWatchOptions(card, watchOptions(record));
    } catch { /* extras are a bonus: the rating is already on screen */ }
    if (signal.aborted || dataSource !== 'tmdb' || !apiKey || !/^tt\d+$/.test(movie.imdbID || '')) return;
    try {
      const data = await omdb({ i: movie.imdbID, plot: 'short' });
      if (signal.aborted || !data || data.Response !== 'True') return;
      const imdb = data.imdbRating && data.imdbRating !== 'N/A' ? [{ label: 'IMDb', value: data.imdbRating }] : [];
      showScores(card, [...imdb, ...omdbScores(data)]);
    } catch { /* same */ }
  }

  function showScores(card, scores) {
    const box = card.querySelector('.imdb-lens-scores');
    box.replaceChildren(...scores.map(({ label, value }) => {
      const item = document.createElement('span');
      const number = document.createElement('strong');
      number.textContent = value;
      item.append(label + ' ', number);
      return item;
    }));
  }

  function showWatchOptions(card, options) {
    const box = card.querySelector('.imdb-lens-watch');
    if (!options) { box.replaceChildren(); return; }
    const MAX_NAMES = 4;
    let country = watchCountry;
    try { country = COUNTRY_NAMES.of(watchCountry); } catch { /* keep the code */ }
    box.innerHTML = '<div class="imdb-lens-watch-head">Where to watch in ' + escapeHtml(country) + '</div>'
      + options.rows.map((row) => {
        const extra = row.names.length - MAX_NAMES;
        const text = escapeHtml(row.names.slice(0, MAX_NAMES).join(', ')) + (extra > 0 ? ' +' + extra : '');
        const names = options.link
          ? '<a href="' + escapeHtml(options.link) + '" target="_blank" rel="noopener noreferrer" title="' + escapeHtml(row.names.join(', ')) + '">' + text + '</a>'
          : '<span>' + text + '</span>';
        return '<div class="imdb-lens-watch-row"><span class="imdb-lens-watch-kind">' + row.label + '</span>' + names + '</div>';
      }).join('')
      + '<div class="imdb-lens-watch-credit">Source: JustWatch</div>';
  }

  // ─── Watchlist and recent lookups ──────────────────────
  // Kept in this browser only (chrome.storage.local); the popup shows them.
  const { MAX_WATCHLIST, splitGenres } = globalThis.CineLenzFilms;
  const MAX_RECENT = 20;

  function filmKey(movie) {
    return /^tt\d+$/.test(movie.imdbID || '') ? movie.imdbID : 'tmdb-' + tmdbCompositeId(movie.tmdbMediaType, movie.tmdbId);
  }

  function filmEntry(movie) {
    return {
      key: filmKey(movie),
      title: movie.Title,
      year: movie.Year && movie.Year !== 'N/A' ? movie.Year : '',
      type: movie.Type === 'series' ? 'Series' : 'Movie',
      genres: splitGenres(movie.Genre),
      poster: posterUrlOf(movie),
      rating: movie.imdbRating && movie.imdbRating !== 'N/A' ? movie.imdbRating : '',
      source: movie.ratingSourceLabel,
      url: movie.detailUrl,
      at: Date.now()
    };
  }

  // One change at a time, so two quick clicks can't overwrite each other.
  // `change` returns the new list, or null to leave it as it is.
  let listQueue = Promise.resolve();
  function updateList(name, change) {
    listQueue = listQueue.then(async () => {
      const stored = await chrome.storage.local.get(name);
      const list = change(Array.isArray(stored[name]) ? stored[name] : []);
      if (list) await chrome.storage.local.set({ [name]: list });
    }).catch(() => {});
    return listQueue;
  }

  function rememberLookup(movie) {
    try { if (chrome.extension.inIncognitoContext) return; } catch { return; }
    const entry = filmEntry(movie);
    updateList('recent', (list) => [entry, ...list.filter((film) => film.key !== entry.key)].slice(0, MAX_RECENT));
    // A saved film gets its newest rating and genres, and keeps its place.
    updateList('watchlist', (list) => (list.some((film) => film.key === entry.key)
      ? list.map((film) => (film.key === entry.key ? { ...entry, at: film.at } : film))
      : null));
  }

  // Resolves to 'saved', 'removed' or 'full'.
  async function toggleSaved(movie) {
    const entry = filmEntry(movie);
    let result = '';
    await updateList('watchlist', (list) => {
      if (list.some((film) => film.key === entry.key)) {
        result = 'removed';
        return list.filter((film) => film.key !== entry.key);
      }
      if (list.length >= MAX_WATCHLIST) {
        result = 'full';
        return null;
      }
      result = 'saved';
      return [entry, ...list];
    });
    return result;
  }

  const SAVE_MESSAGES = {
    saved: 'Saved. Click the CineLenz icon in Chrome, then My Films.',
    removed: 'Removed from your Watchlist.',
    full: 'Your Watchlist is full (' + MAX_WATCHLIST.toLocaleString() + '). Remove a film first.'
  };

  async function loadSaveButtons() {
    try { refreshSaveButtons((await chrome.storage.local.get('watchlist')).watchlist || []); } catch { /* updated or removed */ }
  }

  function refreshSaveButtons(list) {
    document.querySelectorAll('.' + CARD_CLASS + ' .imdb-lens-save').forEach((btn) => {
      const saved = list.some((film) => film.key === btn.dataset.key);
      btn.classList.toggle('is-saved', saved);
      btn.setAttribute('aria-pressed', String(saved));
      btn.textContent = saved ? '✓ Saved' : '+ Save';
      btn.title = saved ? 'Remove from your Watchlist' : 'Add to your Watchlist';
    });
  }

  // ─── Card UI Helpers ───────────────────────────────────
  // Each card keeps where it was asked to be; when its content grows, it is
  // moved just enough to stay on screen.
  const cardState = new WeakMap(); // card → { x, y, render: AbortController }
  const EDGE = 8;

  const cardResizes = new ResizeObserver((entries) => entries.forEach(({ target }) => placeCard(target)));
  on(window, 'resize', () => document.querySelectorAll('.' + CARD_CLASS).forEach(placeCard));

  function placeCard(card) {
    const state = cardState.get(card);
    if (!state) return;
    card.style.left = clamp(state.x, EDGE, Math.max(EDGE, window.innerWidth - card.offsetWidth - EDGE)) + 'px';
    card.style.top = clamp(state.y, EDGE, Math.max(EDGE, window.innerHeight - card.offsetHeight - EDGE)) + 'px';
  }

  function createCard(x, y) {
    removeExistingCards();
    const card = document.createElement('div');
    card.className = CARD_CLASS + ' ' + (darkMode ? 'dark' : 'light');
    card.innerHTML = `
      <div class="imdb-lens-drag-handle" title="Drag to move">
        <svg viewBox="0 0 24 24" fill="currentColor">
          <circle cx="8" cy="6" r="1.6"></circle><circle cx="16" cy="6" r="1.6"></circle>
          <circle cx="8" cy="12" r="1.6"></circle><circle cx="16" cy="12" r="1.6"></circle>
          <circle cx="8" cy="18" r="1.6"></circle><circle cx="16" cy="18" r="1.6"></circle>
        </svg>
      </div>
      <div class="imdb-lens-body"></div>`;
    cardState.set(card, { x, y, render: null });
    document.body.appendChild(card);
    placeCard(card);
    cardResizes.observe(card);
    return card;
  }

  // Replaces the card's content. Timers and listeners of the previous content
  // hang on its signal, so they all end here.
  function setCardContent(card, html) {
    const state = cardState.get(card);
    if (state.render) state.render.abort();
    state.render = new AbortController();
    const body = card.querySelector('.imdb-lens-body');
    body.innerHTML = html;
    body.scrollTop = 0;
    const signal = state.render.signal;
    const close = card.querySelector('.imdb-lens-close');
    if (close) close.addEventListener('click', () => closeCard(card), { signal });
    return signal;
  }

  function closeCard(card) {
    card.dataset.cineLensCancelled = '1'; // stops a scan that is still running
    const state = cardState.get(card);
    if (state && state.render) state.render.abort();
    cardResizes.unobserve(card);
    card.remove();
  }

  function removeExistingCards() {
    document.querySelectorAll('.' + CARD_CLASS).forEach(closeCard);
  }

  function isCancelled(card) {
    return card.dataset.cineLensCancelled === '1' || !card.isConnected;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(value, max));
  }

  // ─── Draggable cards ───────────────────────────────────
  // Delegated on document (not per-card) so listeners never pile up. Only the
  // dedicated grip handle starts a drag, so it never fights with text
  // selection, the manual-search input, or the movie-title link.
  let dragState = null;

  on(document, 'mousedown', (e) => {
    if (e.button !== 0 || !e.target.closest) return;
    const handle = e.target.closest('.imdb-lens-drag-handle');
    const card = handle && handle.closest('.' + CARD_CLASS);
    if (!card) return;
    dragState = { card, startX: e.clientX, startY: e.clientY, left: card.offsetLeft, top: card.offsetTop };
    card.classList.add('imdb-lens-dragging');
    e.preventDefault();
  });

  on(document, 'mousemove', (e) => {
    if (!dragState) return;
    const state = cardState.get(dragState.card);
    if (!state) return;
    state.x = dragState.left + e.clientX - dragState.startX;
    state.y = dragState.top + e.clientY - dragState.startY;
    placeCard(dragState.card);
  });

  on(document, 'mouseup', () => {
    if (!dragState) return;
    dragState.card.classList.remove('imdb-lens-dragging');
    dragState = null;
  });

  // ─── Card content ──────────────────────────────────────
  const CLOSE_BUTTON = '<button class="imdb-lens-close" title="Close">×</button>';
  const LINK_ICON = `<svg class="imdb-link-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
      <polyline points="15 3 21 3 21 9"></polyline>
      <line x1="10" y1="14" x2="21" y2="3"></line>
    </svg>`;

  function searchBox(placeholder, value, extraClass) {
    return `<div class="imdb-lens-manual` + extraClass + `">
        <input type="text" id="imdb-lens-manual-input" placeholder="` + placeholder + `" value="` + escapeHtml(value) + `"
               autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"
               data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
        <button id="imdb-lens-manual-btn">Search</button>
        <div class="imdb-lens-manual-status" id="imdb-lens-manual-status"></div>
      </div>`;
  }

  function noticeLine(notice) {
    return notice ? '<div class="imdb-lens-notice">' + escapeHtml(notice) + '</div>' : '';
  }

  function showLoading(card, message, cancelOpts) {
    const signal = setCardContent(card, `
      <div class="imdb-lens-loading">
        ` + (cancelOpts ? `<button class="imdb-lens-loading-stop" title="Stop and search manually">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="11" cy="11" r="7"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
        </button>` : '') + `
        <div class="imdb-lens-spinner"></div>
        <div>` + escapeHtml(message) + `</div>
      </div>`);

    if (cancelOpts) {
      card.querySelector('.imdb-lens-loading-stop').addEventListener('click', () => {
        card.dataset.cineLensCancelled = '1';
        showManualInput(card, cancelOpts.getText() || '', 'Stopped — enter the title manually:');
      }, { signal });
    }
  }

  function showErrorCard(x, y, message) {
    setCardContent(createCard(x, y), CLOSE_BUTTON + '<div class="imdb-lens-error">' + escapeHtml(message) + '</div>');
  }

  // A LookupError is already worded for the user; anything else is unexpected.
  function errorMessage(err) {
    if (err instanceof LookupError) return err.message;
    if (!extensionAlive()) return REFRESH_MESSAGE;
    console.error('[CineLenz] Error:', err);
    return 'Something went wrong (' + ((err && err.message) || 'unknown') + '). Try typing the title:';
  }

  function showLookupError(card, err, prefill) {
    showManualInput(card, prefill, errorMessage(err));
  }

  function posterUrlOf(movie) {
    return movie.Poster && movie.Poster !== 'N/A' ? safeExternalUrl(movie.Poster, ['image.tmdb.org', 'm.media-amazon.com']) : '';
  }

  function renderMovieCard(card, movie, ocrText, notice) {
    const known = (value) => (value && value !== 'N/A' ? value : '');
    const genres = known(movie.Genre) ? movie.Genre.split(',').map((g) => g.trim()) : [];
    const detailUrl = safeExternalUrl(movie.detailUrl, ['www.imdb.com', 'imdb.com', 'www.themoviedb.org', 'themoviedb.org']);
    const posterUrl = posterUrlOf(movie);
    const trailerSearch = 'https://www.youtube.com/results?' + new URLSearchParams({
      search_query: movie.Title + ' ' + (parseYear(movie.Year) || '') + ' official trailer'
    });

    const signal = setCardContent(card, CLOSE_BUTTON + `
      <div class="imdb-lens-header">
        ` + (posterUrl ? '<img class="imdb-lens-poster" src="' + escapeHtml(posterUrl) + '" alt="' + escapeHtml(movie.Title) + '" />' : '') + `
        <div class="imdb-lens-meta">
          <div class="imdb-lens-title">` + escapeHtml(movie.Title) + ' ' + LINK_ICON + `</div>
          <div class="imdb-lens-rating">
            <span class="star">★</span> ` + escapeHtml(known(movie.imdbRating) || '?') + ` <span class="imdb-lens-rating-source">` + escapeHtml(movie.ratingSourceLabel) + `</span>
          </div>
          <div class="imdb-lens-scores"></div>
          <div class="imdb-lens-year">` + escapeHtml([known(movie.Year), known(movie.Runtime)].filter(Boolean).join(' · ')) + `</div>
          <div class="imdb-lens-year-picker"></div>
          <div class="imdb-lens-genres">` + genres.map((g) => '<span class="imdb-lens-genre-tag">' + escapeHtml(g) + '</span>').join('') + `</div>
        </div>
      </div>
      <div class="imdb-lens-plot">` + escapeHtml(known(movie.Plot) || 'No plot available.') + `</div>
      <div class="imdb-lens-watch"></div>
      ` + (ocrText ? '<div class="imdb-lens-ocr-text">Detected: "' + escapeHtml(ocrText) + '"</div>' : '') + noticeLine(notice) + `
      <div class="imdb-lens-actions">
        ` + (detailUrl ? '<a class="imdb-lens-view-btn" href="' + escapeHtml(detailUrl) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(movie.linkLabel) + ' ' + LINK_ICON + '</a>' : '') + `
        <a class="imdb-lens-action imdb-lens-trailer" href="` + escapeHtml(trailerSearch) + `" target="_blank" rel="noopener noreferrer">▶ Trailer</a>
        <button type="button" class="imdb-lens-action imdb-lens-save" data-key="` + escapeHtml(filmKey(movie)) + `">+ Save</button>
      </div>
      <div class="imdb-lens-save-hint" role="status"></div>
      <div class="imdb-lens-footer">
        <span>` + escapeHtml((movie.Type || 'movie').toUpperCase()) + `</span>
        <span>` + (known(movie.imdbVotes) ? escapeHtml(movie.imdbVotes) + ' votes' : '') + `</span>
      </div>
      ` + searchBox('Wrong movie or rating? Search by title...', '', ' imdb-lens-manual-inline'));

    const poster = card.querySelector('.imdb-lens-poster');
    if (poster) poster.addEventListener('error', () => poster.remove(), { signal });
    card.querySelector('.imdb-lens-title').addEventListener('click', () => {
      if (detailUrl) window.open(detailUrl, '_blank', 'noopener,noreferrer');
    }, { signal });
    showScores(card, movie.scores || []);

    card.querySelector('.imdb-lens-save').addEventListener('click', async (e) => {
      if (!extensionAlive()) {
        e.currentTarget.textContent = 'Refresh page first';
        return;
      }
      const result = await toggleSaved(movie);
      if (!signal.aborted) card.querySelector('.imdb-lens-save-hint').textContent = SAVE_MESSAGES[result] || '';
    }, { signal });
    loadSaveButtons();

    setTimeout(() => {
      if (signal.aborted) return;
      document.addEventListener('click', (e) => { if (!e.composedPath().includes(card)) closeCard(card); }, { signal });
    }, 100);
    closeWhenIdle(card, signal);

    wireInlineSearch(card, signal, (newMovie, query) => renderMovieCard(card, newMovie, query));

    rememberLookup(movie);
    loadExtras(card, movie, signal);
    // Franchises get remade/rebooted under the exact same title a lot
    // (Dune 1984/2021, Aladdin 1992/2019...). This doesn't block the initial
    // render: it fills in a year-picker only if such entries actually exist.
    loadAlternateYears(card, movie, ocrText, signal);
  }

  // Closes a result nobody is using. One timer only, and never while the mouse
  // is on the card or someone is typing in it.
  function closeWhenIdle(card, signal) {
    let timer = null;
    let pointerInside = card.matches(':hover');
    const typing = () => card.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
    const wait = (ms) => {
      clearTimeout(timer);
      if (signal.aborted || pointerInside || typing()) return;
      timer = setTimeout(() => closeCard(card), ms);
    };
    card.addEventListener('mouseenter', () => { pointerInside = true; clearTimeout(timer); }, { signal });
    card.addEventListener('mouseleave', () => { pointerInside = false; wait(5000); }, { signal });
    card.addEventListener('focusin', () => { if (typing()) clearTimeout(timer); }, { signal });
    card.addEventListener('focusout', () => setTimeout(() => wait(5000), 0), { signal });
    signal.addEventListener('abort', () => clearTimeout(timer));
    wait(15000);
  }

  async function loadAlternateYears(card, movie, ocrText, signal) {
    const alternates = await findAlternateYears(movie);
    if (signal.aborted || alternates.length <= 1) return;

    const currentId = movieProviderId(movie);
    const container = card.querySelector('.imdb-lens-year-picker');
    container.innerHTML = alternates.map((alt) => {
      const isActive = alt.id === currentId;
      return '<button class="imdb-lens-year-pill' + (isActive ? ' active' : '') + '" data-id="' + escapeHtml(alt.id)
        + '" title="' + escapeHtml(alt.Title + ' (' + alt.Year + ')') + '"' + (isActive ? ' disabled' : '') + '>'
        + escapeHtml(parseYear(alt.Year) || alt.Year) + '</button>';
    }).join('');

    const pills = container.querySelectorAll('.imdb-lens-year-pill');
    pills.forEach((btn) => {
      btn.addEventListener('click', async () => {
        pills.forEach((b) => { b.disabled = true; });
        const altMovie = await fetchMovieById(btn.dataset.id);
        if (signal.aborted) return;
        if (altMovie) {
          renderMovieCard(card, altMovie, ocrText);
          return;
        }
        pills.forEach((b) => { b.disabled = b.classList.contains('active'); });
      }, { signal });
    });
  }

  function parseYear(yearStr) {
    const match = /\d{4}/.exec(yearStr || '');
    return match ? parseInt(match[0], 10) : 0;
  }

  // The "search a different title" box, used under a result (so a wrong match
  // can be corrected without losing the card) and on its own.
  function wireInlineSearch(card, signal, onSuccess) {
    const input = card.querySelector('#imdb-lens-manual-input');
    const btn = card.querySelector('#imdb-lens-manual-btn');
    const statusEl = card.querySelector('#imdb-lens-manual-status');

    const setStatus = (message, type) => {
      statusEl.textContent = message;
      statusEl.className = 'imdb-lens-manual-status' + (type ? ' ' + type : '');
    };

    const doSearch = async () => {
      const query = input.value.trim();
      if (!query || btn.disabled) return;
      if (!activeApiKey()) { setStatus(missingKeyMessage(), 'error'); return; }
      btn.disabled = true;
      setStatus('Searching...', '');
      try {
        const movie = await searchMovieByQuery(query);
        if (signal.aborted) return;
        if (movie) { onSuccess(movie, query); return; }
        setStatus('No results for "' + query + '". Try a different title.', 'error');
      } catch (err) {
        if (signal.aborted) return;
        setStatus(errorMessage(err), 'error');
      }
      btn.disabled = false;
    };

    btn.addEventListener('click', doSearch, { signal });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); }, { signal });
  }

  function showManualInput(card, detectedText, message, notice) {
    const signal = setCardContent(card, CLOSE_BUTTON
      + '<div class="imdb-lens-error">' + escapeHtml(message) + '</div>'
      + noticeLine(notice)
      + searchBox('Enter movie title...', detectedText || '', ''));
    wireInlineSearch(card, signal, (movie, query) => renderMovieCard(card, movie, query));
    card.querySelector('#imdb-lens-manual-input').focus();
  }

  function safeExternalUrl(value, allowedHosts) {
    if (typeof value !== 'string' || !value) return '';
    try {
      const url = new URL(value, window.location.href);
      if (url.protocol !== 'https:' || !allowedHosts.includes(url.hostname.toLowerCase())) return '';
      return url.href;
    } catch {
      return '';
    }
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  on(document, 'keydown', (e) => {
    if (e.key !== 'Escape') return;
    removeExistingCards(); // also stops a scan that is still running
    removeSelectBtn();
    if (isScanMode) {
      comboArmed = true;
      exitScanMode();
    }
  });

  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onStorageChanged);
  loadSettings();
})();
