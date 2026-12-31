document.addEventListener('DOMContentLoaded', () => {
  // Chrome extension popups grow to fit new content just fine, but don't
  // reliably shrink back down when collapsible content (info boxes)
  // closes — leaving dead space at the bottom. Forcing a reflow via a
  // brief display toggle makes Chrome re-measure and resize the popup
  // window to the now-shorter content.
  function shrinkPopupToContent() {
    requestAnimationFrame(() => {
      document.body.style.display = 'none';
      void document.body.offsetHeight; // force reflow
      document.body.style.display = '';
    });
  }
  // The sub-screen swap is excluded here and handled explicitly
  // (see openScreen/closeScreen) — it has its own slide/fade transition,
  // and firing this display:none/'' hack mid-transition would reset
  // the animation and make it snap instead of sliding smoothly.
  new MutationObserver((mutations) => {
    const relevant = mutations.some((m) => !m.target.classList.contains('sub-screen'));
    if (relevant) shrinkPopupToContent();
  }).observe(document.body, { attributes: true, attributeFilter: ['hidden'], subtree: true });

  // Generic info-button toggle: every ⓘ button reveals the .info-detail
  // block named by its data-info id, one open at a time.
  document.querySelectorAll('.info-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.info);
      if (!target) return;
      const isOpening = target.hasAttribute('hidden');
      document.querySelectorAll('.info-detail[id]').forEach((d) => d.setAttribute('hidden', ''));
      document.querySelectorAll('.info-btn').forEach((b) => b.classList.remove('active'));
      if (isOpening) {
        target.removeAttribute('hidden');
        btn.classList.add('active');
      }
    });
  });

  const SECRET_SETTING_KEYS = ['omdbApiKey', 'tmdbApiKey', 'ocrSpaceApiKey', 'geminiApiKey'];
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

  // Settings and My Films are separate "cards" that slide in over the main
  // screen, so the popup always shows exactly one screen's worth of content at
  // a time. There's a single persistent header for all of them: the gear
  // button itself morphs into a back arrow (same element, swapped icon).
  // API credentials are stored locally; non-secret preferences sync across Chrome.
  const settingsToggleBtn = document.getElementById('settingsToggle');
  const popupContainer = document.getElementById('popupContainer');
  const mainView = document.getElementById('mainView');
  const settingsView = document.getElementById('settingsView');
  const headerTagline = document.getElementById('headerTagline');
  const SCREEN_TRANSITION_MS = 220;
  let settingsCloseTimer = null;

  const GEAR_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <circle cx="12" cy="12" r="3"></circle>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
    </svg>`;
  const BACK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"></polyline></svg>`;

  function openScreen(view, title) {
    clearTimeout(settingsCloseTimer);
    document.querySelectorAll('.sub-screen').forEach((screen) => { if (screen !== view) screen.setAttribute('hidden', ''); });
    view.removeAttribute('hidden');
    // Force layout before adding the classes so the browser has a
    // starting state to transition *from* — otherwise it just snaps.
    void view.offsetHeight;
    // 'settings-active' takes #mainView out of document flow right away;
    // 'settings-open' drives the actual fade/slide. Both flip together on
    // open, so there's never a frame where both screens are in flow at once.
    popupContainer.classList.add('settings-active', 'settings-open');
    settingsCloseTimer = setTimeout(shrinkPopupToContent, SCREEN_TRANSITION_MS);
    updateHeader(title);
  }

  function closeScreen() {
    clearTimeout(settingsCloseTimer);
    // Only flip 'settings-open' now (starts the fade back) — keep
    // 'settings-active' (mainView still out of flow) until the fade finishes,
    // so the sub-screen alone still defines the popup's height for the whole
    // closing animation instead of both screens briefly stacking in flow.
    popupContainer.classList.remove('settings-open');
    settingsCloseTimer = setTimeout(() => {
      popupContainer.classList.remove('settings-active');
      document.querySelectorAll('.sub-screen').forEach((screen) => screen.setAttribute('hidden', ''));
      shrinkPopupToContent();
    }, SCREEN_TRANSITION_MS);
    updateHeader('');
  }

  function updateHeader(title) {
    const label = title ? 'Back' : 'API Settings';
    settingsToggleBtn.innerHTML = title ? BACK_ICON : GEAR_ICON;
    settingsToggleBtn.setAttribute('aria-label', label);
    settingsToggleBtn.title = label;
    settingsToggleBtn.setAttribute('aria-expanded', String(!!title));
    headerTagline.textContent = title || 'Movie info at your fingertips';
    headerTagline.classList.toggle('tagline-accent', !!title);
  }

  settingsToggleBtn.addEventListener('click', () => {
    if (popupContainer.classList.contains('settings-open')) closeScreen();
    else openScreen(settingsView, 'Settings');
  });

  // ─── My Films: Watchlist and recent lookups ────────────
  const { MAX_WATCHLIST, splitGenres, genresOf, genreCounts, filmLink, posterLink } = CineLenzFilms;
  const filmsView = document.getElementById('filmsView');
  const filmList = document.getElementById('filmList');
  const filmGenres = document.getElementById('filmGenres');
  const filmsSummary = document.getElementById('filmsSummary');
  const filmTabs = [...document.querySelectorAll('.film-tab')];
  const BOOKMARK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg>';
  const EMPTY_TEXT = {
    watchlist: 'Nothing saved yet. Look up a film and press “+ Save” on its card.',
    recent: 'No lookups yet. The last 20 films you look up will appear here.'
  };
  const PAGE_SIZE = 100;     // rows drawn at a time, so a long list opens quickly
  const GENRES_SHOWN = 6;    // the rest wait behind "More"
  let films = { watchlist: [], recent: [] };
  let shownList = 'watchlist';
  let shownGenre = '';       // '' = all
  let allGenresShown = false;
  let rowsShown = PAGE_SIZE;
  let selecting = false;     // Watchlist only
  const picked = new Set();  // keys of the ticked films; they stay ticked when the genre changes
  let removed = [];          // [place, film] of the last removal, for Undo

  function shownFilms() {
    return shownList === 'watchlist' && shownGenre
      ? films.watchlist.filter((film) => genresOf(film).includes(shownGenre))
      : films[shownList];
  }

  function filmRow(film) {
    const saved = films.watchlist.some((item) => item.key === film.key);
    const row = document.createElement(selecting ? 'label' : 'div');
    row.className = 'film-row';

    const thumb = document.createElement('div');
    thumb.className = 'film-thumb';
    const poster = posterLink(film);
    if (poster) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = poster;
      img.addEventListener('error', () => img.remove());
      thumb.appendChild(img);
    }

    const info = document.createElement(selecting ? 'div' : 'a');
    info.className = 'film-info';
    const link = selecting ? '' : filmLink(film);
    if (link) Object.assign(info, { href: link, target: '_blank', rel: 'noopener noreferrer' });
    const name = document.createElement('div');
    name.className = 'film-name';
    name.textContent = film.title;
    const meta = document.createElement('div');
    meta.className = 'film-meta';
    const score = document.createElement('strong');
    score.textContent = '★ ' + (film.rating || '?');
    meta.append(score, ' ' + [film.source, film.year, film.type].filter(Boolean).join(' · '));
    info.append(name, meta);

    if (selecting) {
      const tick = document.createElement('input');
      tick.type = 'checkbox';
      tick.className = 'film-tick';
      tick.checked = picked.has(film.key);
      tick.addEventListener('change', () => {
        if (tick.checked) picked.add(film.key);
        else picked.delete(film.key);
        renderPicked();
      });
      row.append(tick, thumb, info);
      return row;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'film-btn' + (saved ? ' is-saved' : '');
    btn.innerHTML = BOOKMARK_ICON;
    const full = !saved && films.watchlist.length >= MAX_WATCHLIST;
    btn.disabled = full;
    btn.title = saved ? 'Remove from Watchlist' : full ? 'Your Watchlist is full' : 'Add to Watchlist';
    btn.setAttribute('aria-label', btn.title + ': ' + film.title);
    btn.addEventListener('click', () => {
      // onChanged below redraws the list
      if (saved) removeFilms(new Set([film.key]));
      else chrome.storage.local.set({ watchlist: [{ ...film, at: Date.now() }, ...films.watchlist] });
    });

    row.append(thumb, info, btn);
    return row;
  }

  function genreChip(label, count, pressed, onClick) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'film-chip';
    chip.setAttribute('aria-pressed', String(pressed));
    chip.append(label);
    if (count) {
      const number = document.createElement('span');
      number.textContent = count;
      chip.append(' ', number);
    }
    chip.addEventListener('click', onClick);
    return chip;
  }

  function renderGenres() {
    const counts = genreCounts(films.watchlist);
    if (shownGenre && !counts.some(([name]) => name === shownGenre)) shownGenre = ''; // its last film was removed
    filmGenres.hidden = shownList !== 'watchlist' || films.watchlist.length < 2 || !counts.length;
    if (filmGenres.hidden) return;
    const choose = (name) => () => {
      shownGenre = name;
      rowsShown = PAGE_SIZE;
      filmList.scrollTop = 0;
      renderFilms();
      shrinkPopupToContent();
    };
    // A chosen genre always stays visible, even when it is one of the rarer ones.
    const visible = allGenresShown ? counts : counts.filter(([name], index) => index < GENRES_SHOWN || name === shownGenre);
    const chips = [
      genreChip('All', films.watchlist.length, !shownGenre, choose('')),
      ...visible.map(([name, count]) => genreChip(name, count, name === shownGenre, choose(name)))
    ];
    if (counts.length > GENRES_SHOWN) {
      const toggle = genreChip(allGenresShown ? 'Less' : 'More', 0, false, () => {
        allGenresShown = !allGenresShown;
        renderFilms();
        shrinkPopupToContent();
      });
      toggle.removeAttribute('aria-pressed');
      toggle.setAttribute('aria-expanded', String(allGenresShown));
      toggle.classList.add('film-chip-more');
      chips.push(toggle);
    }
    filmGenres.replaceChildren(...chips);
  }

  function renderFilms() {
    const count = films.watchlist.length;
    filmsSummary.textContent = count
      ? count.toLocaleString() + (count === 1 ? ' film' : ' films') + ' in your Watchlist.'
      : 'Your Watchlist and recent lookups.';
    filmTabs.forEach((tab) => {
      tab.setAttribute('aria-selected', String(tab.dataset.list === shownList));
      if (tab.dataset.list === 'watchlist') tab.textContent = count ? 'Watchlist (' + count.toLocaleString() + ')' : 'Watchlist';
    });
    renderGenres();
    const list = shownFilms();
    if (list.length) {
      const scrollTop = filmList.scrollTop;
      filmList.replaceChildren(...list.slice(0, rowsShown).map(filmRow));
      if (list.length > rowsShown) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'text-btn film-more';
        more.textContent = 'Show more (' + (list.length - rowsShown).toLocaleString() + ' left)';
        more.addEventListener('click', () => { rowsShown += PAGE_SIZE; renderFilms(); });
        filmList.append(more);
      }
      filmList.scrollTop = scrollTop;
    } else {
      const empty = document.createElement('p');
      empty.className = 'film-empty';
      empty.textContent = EMPTY_TEXT[shownList];
      filmList.replaceChildren(empty);
    }
    document.getElementById('recentActions').hidden = shownList !== 'recent' || !list.length;
    document.getElementById('watchlistActions').hidden = shownList !== 'watchlist' || !count || selecting;
    document.getElementById('filmTop').hidden = selecting;
    selectButton.hidden = shownList !== 'watchlist' || !count;
    document.getElementById('pickBar').hidden = document.getElementById('pickActions').hidden = !selecting;
    document.getElementById('filmNotice').hidden = !removed.length;
    document.getElementById('noticeText').textContent = filmCount(removed.length) + ' removed.';
    if (selecting) renderPicked();
  }

  // ─── Selecting several saved films ─────────────────────
  const selectButton = document.getElementById('selectFilms');
  const pickAll = document.getElementById('pickAll');
  const pickExport = document.getElementById('pickExport');
  const pickRemove = document.getElementById('pickRemove');

  function filmCount(count) {
    return count.toLocaleString() + (count === 1 ? ' film' : ' films');
  }

  function allShownPicked() {
    return shownFilms().every((film) => picked.has(film.key));
  }

  function renderPicked() {
    const count = picked.size;
    document.getElementById('pickCount').textContent = count ? count.toLocaleString() + ' selected' : 'Tick the films';
    pickAll.textContent = allShownPicked() ? 'Unselect all' : 'Select all';
    pickExport.disabled = pickRemove.disabled = !count;
    pickExport.textContent = count ? 'Export ' + filmCount(count) : 'Export';
    pickRemove.textContent = count ? 'Remove ' + filmCount(count) : 'Remove';
  }

  function setSelecting(on) {
    selecting = on;
    picked.clear();
    removed = [];
    renderFilms();
    shrinkPopupToContent();
  }

  async function removeFilms(keys) {
    const { watchlist = [] } = await chrome.storage.local.get('watchlist');
    removed = shownList === 'watchlist' ? [...watchlist.entries()].filter(([, film]) => keys.has(film.key)) : [];
    selecting = false;
    picked.clear();
    await chrome.storage.local.set({ watchlist: watchlist.filter((film) => !keys.has(film.key)) });
  }

  async function undoRemove() {
    const { watchlist = [] } = await chrome.storage.local.get('watchlist');
    const saved = new Set(watchlist.map((film) => film.key));
    removed.forEach(([place, film]) => { if (!saved.has(film.key)) watchlist.splice(place, 0, film); });
    removed = [];
    await chrome.storage.local.set({ watchlist: watchlist.slice(0, MAX_WATCHLIST) });
  }

  selectButton.addEventListener('click', () => { setSelecting(true); pickAll.focus(); });
  document.getElementById('pickCancel').addEventListener('click', () => { setSelecting(false); selectButton.focus(); });
  pickAll.addEventListener('click', () => {
    const unpick = allShownPicked();
    shownFilms().forEach((film) => { if (unpick) picked.delete(film.key); else picked.add(film.key); });
    renderFilms();
  });
  pickRemove.addEventListener('click', () => removeFilms(new Set(picked)));
  pickExport.addEventListener('click', async () => {
    // The export page reads the choice from here; it is forgotten when Chrome closes.
    await chrome.storage.session.set({ exportPicked: [...picked] });
    chrome.tabs.create({ url: chrome.runtime.getURL('export.html') + '?picked=1' });
  });
  document.getElementById('undoRemove').addEventListener('click', undoRemove);

  function loadFilms() {
    chrome.storage.local.get(['watchlist', 'recent'], (res) => {
      films = {
        watchlist: Array.isArray(res.watchlist) ? res.watchlist : [],
        recent: Array.isArray(res.recent) ? res.recent : []
      };
      const saved = new Set(films.watchlist.map((film) => film.key));
      picked.forEach((key) => { if (!saved.has(key)) picked.delete(key); }); // removed in another tab
      if (!saved.size) selecting = false;
      renderFilms();
      if (!filmsView.hasAttribute('hidden')) shrinkPopupToContent();
    });
  }

  document.getElementById('openFilms').addEventListener('click', () => {
    setSelecting(false);
    openScreen(filmsView, 'My Films');
    fillMissingGenres();
  });
  document.getElementById('clearRecent').addEventListener('click', () => chrome.storage.local.set({ recent: [] }));
  document.getElementById('exportFilms').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('export.html') + (shownGenre ? '?genre=' + encodeURIComponent(shownGenre) : '') });
  });
  filmTabs.forEach((tab) => tab.addEventListener('click', () => {
    shownList = tab.dataset.list;
    removed = [];
    rowsShown = PAGE_SIZE;
    filmList.scrollTop = 0;
    renderFilms();
    shrinkPopupToContent();
  }));
  chrome.storage.onChanged.addListener((changes) => {
    if ('watchlist' in changes || 'recent' in changes) loadFilms();
  });
  loadFilms();

  // Films saved before genres were kept have none. Ask for a few each time
  // My Films is opened, so it never eats much of the daily limit.
  const GENRE_LOOKUPS = 10;
  let fillingGenres = false;

  async function fillMissingGenres() {
    const missing = films.watchlist.filter((film) => !Array.isArray(film.genres)).slice(0, GENRE_LOOKUPS);
    if (fillingGenres || !missing.length) return;
    fillingGenres = true;
    const keys = await chrome.storage.local.get(['omdbApiKey', 'tmdbApiKey']);
    const found = new Map();
    try {
      for (const film of missing) {
        const genres = await fetchGenres(film.key, keys);
        if (genres) found.set(film.key, genres);
      }
    } catch { /* no connection or no requests left: the next opening tries again */ }
    if (found.size) {
      const { watchlist } = await chrome.storage.local.get('watchlist');
      await chrome.storage.local.set({
        watchlist: (watchlist || []).map((film) => (found.has(film.key) ? { ...film, genres: found.get(film.key) } : film))
      });
    }
    fillingGenres = false;
  }

  // Resolves to null when the film can't be asked for with the keys at hand.
  async function fetchGenres(key, { omdbApiKey, tmdbApiKey }) {
    const tmdb = async (path, extra = '') => {
      const { status, data } = await askDatabase('https://api.themoviedb.org/3' + path + '?api_key=' + encodeURIComponent(tmdbApiKey) + extra);
      if (status !== 200) throw new Error('TMDB ' + status);
      return data;
    };
    const names = (data) => splitGenres((data.genres || []).map((genre) => genre.name).join(','));
    const own = /^tmdb-(movie|tv)-(\d+)$/.exec(key);
    if (own) return tmdbApiKey ? names(await tmdb('/' + own[1] + '/' + own[2])) : null;
    if (!/^tt\d+$/.test(key)) return null;
    if (omdbApiKey) {
      const { data } = await askDatabase('https://www.omdbapi.com/?i=' + key + '&apikey=' + encodeURIComponent(omdbApiKey));
      if (data.Response !== 'True') throw new Error(data.Error || 'OMDb');
      return splitGenres(data.Genre);
    }
    if (!tmdbApiKey) return null;
    const match = await tmdb('/find/' + key, '&external_source=imdb_id');
    const film = (match.movie_results || [])[0];
    const show = (match.tv_results || [])[0];
    return film || show ? names(await tmdb((film ? '/movie/' : '/tv/') + (film || show).id)) : null;
  }

  // Keys default to type="password" (dots, not plain text) so a glance at
  // someone's screen or a screen-share doesn't leak them. Each field gets
  // its own 👁 toggle for when the user actually wants to check/copy one.
  document.querySelectorAll('.key-toggle-visibility').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      if (!input) return;
      const nowVisible = input.type === 'password';
      input.type = nowVisible ? 'text' : 'password';
      btn.classList.toggle('active', nowVisible);
    });
  });

  const apiKeyInput = document.getElementById('apiKey');
  const tmdbApiKeyInput = document.getElementById('tmdbApiKey');
  const sourceOmdbRadio = document.getElementById('sourceOmdb');
  const sourceTmdbRadio = document.getElementById('sourceTmdb');
  const omdbExtra = document.getElementById('omdbExtra');
  const tmdbExtra = document.getElementById('tmdbExtra');
  const watchCountrySelect = document.getElementById('watchCountry');
  const watchNote = document.getElementById('watchNote');
  const saveBtn = document.getElementById('saveKey');
  const statusDiv = document.getElementById('keyStatus');
  const darkModeToggle = document.getElementById('darkMode');
  const stickyModeToggle = document.getElementById('stickyMode');
  const textSelectToggle = document.getElementById('textSelectEnabled');

  const ocrLocalRadio = document.getElementById('ocrLocal');
  const ocrGeminiRadio = document.getElementById('ocrGemini');
  const geminiKeyGroup = document.getElementById('geminiKeyGroup');
  const geminiApiKeyInput = document.getElementById('geminiApiKey');
  const geminiModelSelect = document.getElementById('geminiModel');
  const refreshModelsBtn = document.getElementById('refreshModels');
  const modelListStatus = document.getElementById('modelListStatus');
  const saveOcrBtn = document.getElementById('saveOcrSettings');
  const ocrStatusDiv = document.getElementById('ocrStatus');
  let savedGeminiModel = '';

  function populateModelSelect(models, preserveValue) {
    const toKeep = preserveValue || geminiModelSelect.value;
    geminiModelSelect.innerHTML = '';
    models.forEach((id) => {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      geminiModelSelect.appendChild(opt);
    });
    if (toKeep && models.includes(toKeep)) {
      geminiModelSelect.value = toKeep;
    } else if (!models.includes(geminiModelSelect.value) && models.length) {
      // Saved/previous model no longer exists on this account — fall
      // back to the top-ranked (recommended) entry instead of silently
      // keeping a dead value.
      geminiModelSelect.value = models[0];
    }
  }

  function refreshModelList(silent) {
    const key = geminiApiKeyInput.value.trim();
    if (!key) {
      if (!silent) {
        modelListStatus.textContent = 'Enter your Gemini API key first, then tap ⟳.';
      }
      return;
    }
    refreshModelsBtn.classList.add('spinning');
    if (!silent) modelListStatus.textContent = 'Fetching current models from your account...';

    chrome.runtime.sendMessage({ action: 'listGeminiModels', apiKey: key }, (response) => {
      refreshModelsBtn.classList.remove('spinning');
      if (chrome.runtime.lastError || !response || response.error) {
        const msg = (response && response.error) || chrome.runtime.lastError?.message || 'Unknown error';
        modelListStatus.textContent = 'Could not fetch models (' + msg + '). Check your key, or try again.';
        return;
      }
      if (!response.models || !response.models.length) {
        modelListStatus.textContent = 'No usable models found for this key.';
        return;
      }
      const wanted = geminiModelSelect.value || savedGeminiModel;
      populateModelSelect(response.models, wanted);
      modelListStatus.textContent = wanted && !response.models.includes(wanted)
        ? wanted + ' is no longer available to you. Press Save OCR Settings to use ' + geminiModelSelect.value + '.'
        : response.models.length + ' models loaded from your account.';
    });
  }

  function applyProviderVisibility() {
    const isTmdb = sourceTmdbRadio.checked;
    // The key of the database that isn't selected is optional: say what it adds.
    omdbExtra.hidden = !isTmdb;
    tmdbExtra.hidden = isTmdb;
    updateWatchNote();
  }

  function updateWatchNote() {
    watchNote.textContent = watchCountrySelect.value !== 'off' && !tmdbApiKeyInput.value.trim()
      ? 'Needs a free TMDB key, even if you use OMDb for ratings.'
      : '';
  }

  // Countries JustWatch covers through TMDB, India first.
  const WATCH_COUNTRIES = ['AE', 'AR', 'AT', 'AU', 'BD', 'BE', 'BR', 'CA', 'CH', 'CL', 'CO', 'CZ', 'DE', 'DK', 'EG', 'ES', 'FI',
    'FR', 'GB', 'GR', 'HK', 'HU', 'ID', 'IE', 'IL', 'IT', 'JP', 'KE', 'KR', 'MX', 'MY', 'NG', 'NL', 'NO', 'NZ', 'PH', 'PK', 'PL',
    'PT', 'QA', 'RO', 'SA', 'SE', 'SG', 'TH', 'TR', 'TW', 'US', 'ZA'];
  const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
  const countryOptions = WATCH_COUNTRIES
    .map((code) => ({ code, name: regionNames.of(code) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  [{ code: 'IN', name: 'India' }, ...countryOptions, { code: 'off', name: 'Don’t show it' }].forEach(({ code, name }) => {
    watchCountrySelect.appendChild(new Option(name, code));
  });
  watchCountrySelect.addEventListener('change', updateWatchNote);
  tmdbApiKeyInput.addEventListener('input', updateWatchNote);

  function applyOcrVisibility() {
    geminiKeyGroup.classList.toggle('is-inactive', !ocrGeminiRadio.checked);
  }

  readCineLenzSettings(
    ['omdbApiKey', 'tmdbApiKey', 'dataSource', 'watchCountry', 'darkMode', 'stickyMode', 'textSelectEnabled', 'ocrEngine', 'geminiApiKey', 'geminiModel'],
    (result) => {
      if (result.omdbApiKey) apiKeyInput.value = result.omdbApiKey;
      if (result.tmdbApiKey) tmdbApiKeyInput.value = result.tmdbApiKey;
      const isTmdb = result.dataSource === 'tmdb';
      sourceOmdbRadio.checked = !isTmdb;
      sourceTmdbRadio.checked = isTmdb;
      watchCountrySelect.value = result.watchCountry || 'IN';
      if (!watchCountrySelect.value) watchCountrySelect.value = 'IN';
      applyProviderVisibility();
      darkModeToggle.checked = result.darkMode !== false;
      stickyModeToggle.checked = !!result.stickyMode;
      textSelectToggle.checked = result.textSelectEnabled !== false;

      const isGemini = result.ocrEngine === 'gemini';
      ocrLocalRadio.checked = !isGemini;
      ocrGeminiRadio.checked = isGemini;
      if (result.geminiApiKey) geminiApiKeyInput.value = result.geminiApiKey;
      savedGeminiModel = result.geminiModel || '';
      if (savedGeminiModel) {
        // Seed the dropdown with the saved choice immediately so it isn't
        // blank while the live fetch (below) is in flight.
        populateModelSelect([savedGeminiModel], savedGeminiModel);
      }
      applyOcrVisibility();

      if (result.geminiApiKey) refreshModelList(true);
    }
  );

  sourceOmdbRadio.addEventListener('change', applyProviderVisibility);
  sourceTmdbRadio.addEventListener('change', applyProviderVisibility);
  ocrLocalRadio.addEventListener('change', applyOcrVisibility);
  ocrGeminiRadio.addEventListener('change', applyOcrVisibility);
  refreshModelsBtn.addEventListener('click', () => refreshModelList(false));

  // Auto-fetch the live model list as soon as a key is entered, instead
  // of relying on the user to notice and tap the ⟳ button — 'change'
  // covers paste + tab-away, 'blur' covers click-away.
  let autoRefreshTimer = null;
  function scheduleAutoRefresh() {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = setTimeout(() => {
      if (geminiApiKeyInput.value.trim()) refreshModelList(false);
    }, 400);
  }
  geminiApiKeyInput.addEventListener('change', scheduleAutoRefresh);
  geminiApiKeyInput.addEventListener('blur', scheduleAutoRefresh);
  geminiApiKeyInput.addEventListener('paste', scheduleAutoRefresh);

  saveOcrBtn.addEventListener('click', () => {
    const ocrEngine = ocrGeminiRadio.checked ? 'gemini' : 'local';
    const geminiApiKey = geminiApiKeyInput.value.trim();
    const geminiModel = geminiModelSelect.value;

    if (ocrEngine === 'gemini' && !geminiApiKey) {
      ocrStatusDiv.textContent = 'Please enter a Gemini API key, or switch back to PP-OCR.';
      ocrStatusDiv.className = 'status error';
      setTimeout(() => { ocrStatusDiv.textContent = ''; ocrStatusDiv.className = 'status'; }, 3000);
      return;
    }

    chrome.storage.local.set({ geminiApiKey }, () => {
      chrome.storage.sync.set({ ocrEngine, geminiModel }, () => {
        savedGeminiModel = geminiModel;
        ocrStatusDiv.textContent = 'OCR settings saved!';
        ocrStatusDiv.className = 'status success';
        setTimeout(() => { ocrStatusDiv.textContent = ''; ocrStatusDiv.className = 'status'; }, 3000);
      });
    });
  });

  saveBtn.addEventListener('click', () => {
    const dataSource = sourceTmdbRadio.checked ? 'tmdb' : 'omdb';
    const omdbKey = apiKeyInput.value.trim();
    const tmdbKey = tmdbApiKeyInput.value.trim();
    const activeKey = dataSource === 'tmdb' ? tmdbKey : omdbKey;

    if (!activeKey) {
      showStatus('Please enter an API key for ' + (dataSource === 'tmdb' ? 'TMDB' : 'OMDb') + '.', 'error');
      return;
    }

    chrome.storage.local.set({ omdbApiKey: omdbKey, tmdbApiKey: tmdbKey }, () => {
      chrome.storage.sync.set({ dataSource, watchCountry: watchCountrySelect.value }, async () => {
        showStatus('Saved. Checking your keys...', 'success', true);
        const problems = (await Promise.all([checkOmdbKey(omdbKey), checkTmdbKey(tmdbKey)])).filter(Boolean);
        if (problems.length) showStatus('Saved, but ' + problems.join(' '), 'error', true);
        else showStatus(omdbKey && tmdbKey ? 'Saved. Both keys work.' : 'Saved. Your key works.', 'success');
      });
    });
  });

  // Tries a key once when it is saved, so a typing mistake shows up here and
  // not later as a failed lookup. Returns '' when all is well.
  async function askDatabase(url) {
    const res = await fetch(url, { credentials: 'omit' });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  async function checkOmdbKey(key) {
    if (!key) return '';
    try {
      const { status, data } = await askDatabase('https://www.omdbapi.com/?i=tt0111161&apikey=' + encodeURIComponent(key));
      if (/limit/i.test(data.Error || '')) return 'your OMDb daily limit is used up for today.';
      if (status === 401 || /api key/i.test(data.Error || '')) {
        return 'OMDb did not accept that key. If it is new, open the activation link OMDb emailed you.';
      }
      return '';
    } catch { return 'OMDb could not be reached to check the key.'; }
  }

  async function checkTmdbKey(key) {
    if (!key) return '';
    try {
      const { status } = await askDatabase('https://api.themoviedb.org/3/configuration?api_key=' + encodeURIComponent(key));
      return status === 401 ? 'TMDB did not accept that key. Copy the short “API Key”, not the long “Read Access Token”.' : '';
    } catch { return 'TMDB could not be reached to check the key.'; }
  }

  // Open tabs pick these up from storage by themselves.
  darkModeToggle.addEventListener('change', () => chrome.storage.sync.set({ darkMode: darkModeToggle.checked }));
  stickyModeToggle.addEventListener('change', () => chrome.storage.sync.set({ stickyMode: stickyModeToggle.checked }));
  textSelectToggle.addEventListener('change', () => chrome.storage.sync.set({ textSelectEnabled: textSelectToggle.checked }));

  // ─── Activation Combo (customizable, Mac-aware) ────────
  // Mac keyboards route some Ctrl+Alt combos through OS-level input-source
  // switching, so Cmd+Option is used as the default there instead;
  // Windows/Linux keep the original Ctrl+Alt+Z. Either way it's fully
  // overridable below via a real recorded keypress.
  const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgentData?.platform || '');

  function defaultCombo() {
    return IS_MAC
      ? { ctrl: false, alt: true, shift: false, meta: true, key: 'z' }
      : { ctrl: true, alt: true, shift: false, meta: false, key: 'z' };
  }

  function comboModifierLabels(combo) {
    const labels = [];
    if (combo.ctrl) labels.push('Ctrl');
    if (combo.meta) labels.push(IS_MAC ? 'Cmd' : 'Win');
    if (combo.alt) labels.push(IS_MAC ? 'Option' : 'Alt');
    if (combo.shift) labels.push('Shift');
    return labels;
  }

  function formatComboLabel(combo) {
    return [...comboModifierLabels(combo), (combo.key || '').toUpperCase()].join('+');
  }

  const comboPillsDisplay = document.getElementById('comboPillsDisplay');
  const howToComboLabel = document.getElementById('howToComboLabel');
  const comboRecorder = document.getElementById('comboRecorder');
  const saveComboBtn = document.getElementById('saveCombo');
  const resetComboBtn = document.getElementById('resetCombo');
  const comboStatus = document.getElementById('comboStatus');
  const comboHint = document.getElementById('comboHint');

  if (comboHint) {
    comboHint.textContent = IS_MAC
      ? 'Needs at least one modifier key (Cmd/Option/Ctrl/Shift) plus a letter or number.'
      : 'Needs at least one modifier key (Ctrl/Alt/Shift/Win) plus a letter or number.';
  }

  let currentCombo = defaultCombo();
  let recordedCombo = null;

  // The badge icon itself is deliberately static (just a generic "3 keys"
  // glyph, no text) since the combo is fully user-customizable — the
  // actual current shortcut is shown as real pills below the description,
  // and in the How to Use card, both rendered here.
  function renderCombo(combo) {
    const modLabels = comboModifierLabels(combo);
    const keyLabel = (combo.key || '').toUpperCase();

    comboPillsDisplay.innerHTML = '';
    [...modLabels, keyLabel].forEach((part, i) => {
      if (i > 0) {
        const plus = document.createElement('span');
        plus.className = 'combo-plus';
        plus.textContent = '+';
        comboPillsDisplay.appendChild(plus);
      }
      const kbd = document.createElement('kbd');
      kbd.textContent = part;
      comboPillsDisplay.appendChild(kbd);
    });

    if (howToComboLabel) howToComboLabel.textContent = formatComboLabel(combo);
  }

  chrome.storage.sync.get(['activationCombo'], (res) => {
    currentCombo = res.activationCombo && res.activationCombo.key ? res.activationCombo : defaultCombo();
    renderCombo(currentCombo);
  });

  function setComboStatus(text, kind) {
    comboStatus.textContent = text;
    comboStatus.className = kind || '';
    if (text) {
      setTimeout(() => {
        comboStatus.textContent = '';
        comboStatus.className = '';
      }, 3000);
    }
  }

  function resetRecorderUI() {
    comboRecorder.textContent = 'Click here, then press keys…';
    comboRecorder.classList.remove('has-combo', 'recording');
    saveComboBtn.disabled = true;
    recordedCombo = null;
  }

  function stopRecording() {
    comboRecorder.classList.remove('recording');
  }

  // The letter or digit on the key, by its position when the keyboard types
  // something else there (a Hindi layout, Option on a Mac, Shift+1 giving "!").
  // content.js works it out the same way.
  function eventKey(e) {
    const key = typeof e.key === 'string' ? e.key.toLowerCase() : '';
    if (/^[a-z0-9]$/.test(key)) return key;
    const physical = /^(?:Key([A-Z])|(?:Digit|Numpad)([0-9]))$/.exec(e.code || '');
    return physical ? (physical[1] || physical[2]).toLowerCase() : key;
  }

  // Listens on the recorder itself, so keys typed anywhere else in the popup
  // (an API key, for example) are never swallowed.
  comboRecorder.addEventListener('keydown', (e) => {
    if (!comboRecorder.classList.contains('recording')) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') {
      resetRecorderUI();
      return;
    }
    // Wait for a real (non-modifier) key before treating this as a
    // complete combo — a bare Ctrl press alone isn't a usable shortcut.
    if (['Control', 'Alt', 'AltGraph', 'Shift', 'Meta', 'OS'].includes(e.key)) return;

    const candidate = { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, key: eventKey(e) };
    if (!candidate.ctrl && !candidate.alt && !candidate.shift && !candidate.meta) {
      setComboStatus('Include at least one modifier key (Ctrl/Alt/Shift/Cmd).', 'error');
      return;
    }
    if (!/^[a-z0-9]$/.test(candidate.key)) {
      setComboStatus('Use a letter or a number with it.', 'error');
      return;
    }

    recordedCombo = candidate;
    comboRecorder.textContent = formatComboLabel(candidate);
    comboRecorder.classList.add('has-combo');
    saveComboBtn.disabled = false;
    setComboStatus('', '');
    stopRecording();
  });

  comboRecorder.addEventListener('blur', () => {
    if (comboRecorder.classList.contains('recording')) resetRecorderUI();
  });

  comboRecorder.addEventListener('click', () => {
    recordedCombo = null;
    saveComboBtn.disabled = true;
    comboRecorder.textContent = 'Press your shortcut now…';
    comboRecorder.classList.add('recording');
    comboRecorder.classList.remove('has-combo');
    setComboStatus('', '');
    comboRecorder.focus();
  });

  saveComboBtn.addEventListener('click', () => {
    if (!recordedCombo) return;
    chrome.storage.sync.set({ activationCombo: recordedCombo }, () => {
      currentCombo = recordedCombo;
      renderCombo(currentCombo);
      resetRecorderUI();
      setComboStatus('Shortcut saved!', 'success');
    });
  });

  resetComboBtn.addEventListener('click', () => {
    const def = defaultCombo();
    chrome.storage.sync.set({ activationCombo: def }, () => {
      currentCombo = def;
      renderCombo(currentCombo);
      resetRecorderUI();
      setComboStatus('Reset to default.', 'success');
    });
  });

  let statusTimer = null;
  function showStatus(msg, type, keep) {
    clearTimeout(statusTimer);
    statusDiv.textContent = msg;
    statusDiv.className = `status ${type}`;
    if (!keep) statusTimer = setTimeout(() => { statusDiv.textContent = ''; statusDiv.className = 'status'; }, 4000);
  }
});
