// The page behind My Films → Export: shows the Watchlist as a clean sheet and
// saves it as one HTML file or, through Chrome's print window, as a PDF.
(async () => {
  'use strict';
  const { genresOf, genreCounts, filmLink, posterLink } = CineLenzFilms;
  const sheet = document.getElementById('sheet');
  const scope = document.getElementById('scope');
  const status = document.getElementById('status');
  const htmlButton = document.getElementById('saveHtml');
  const pdfButton = document.getElementById('savePdf');
  const BY_GENRE = '*genre';
  const PICKED = '*picked';

  const stored = await chrome.storage.local.get('watchlist');
  const films = Array.isArray(stored.watchlist) ? stored.watchlist : [];
  // Films ticked in My Films before Export was pressed.
  const asked = new URLSearchParams(location.search);
  const { exportPicked = [] } = asked.has('picked') ? await chrome.storage.session.get('exportPicked') : {};
  const pickedKeys = new Set(exportPicked);
  const pickedFilms = films.filter((film) => pickedKeys.has(film.key));
  const counts = genreCounts(films);

  function make(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
  }

  function countText(number) {
    return number.toLocaleString() + (number === 1 ? ' title' : ' titles');
  }

  // ─── Drawing the sheet ─────────────────────────────────
  // A film without a poster gets a plain block of the same size.
  function posterBox(film) {
    const url = posterLink(film);
    if (!url) return make('div', 'film-poster');
    const poster = make('img', 'film-poster');
    poster.alt = '';
    poster.referrerPolicy = 'no-referrer';
    poster.addEventListener('error', () => poster.replaceWith(make('div', 'film-poster')));
    poster.src = url;
    return poster;
  }

  function filmItem(film) {

    const link = filmLink(film);
    const title = make(link ? 'a' : 'span', 'film-title', film.title || 'Untitled');
    if (link) Object.assign(title, { href: link, target: '_blank', rel: 'noopener noreferrer' });

    const facts = make('div', 'film-facts');
    if (film.rating) facts.append(make('span', 'star', '★'), ' ', make('strong', '', film.rating), ' ' + (film.source || ''));
    const rest = [film.year, film.type].filter(Boolean).join(' · ');
    if (rest) facts.append((film.rating ? ' · ' : '') + rest);

    const text = make('div', 'film-text', title, facts);
    const genres = genresOf(film);
    if (genres.length) text.append(make('div', 'film-kinds', genres.join(', ')));
    return make('li', 'film', posterBox(film), text);
  }

  function filmGrid(list) {
    return make('ul', 'films', ...list.map(filmItem));
  }

  function heading(name, number) {
    return make('h2', '', name + ' ', make('span', '', String(number)));
  }

  function chosenGenre() {
    return [BY_GENRE, PICKED].includes(scope.value) ? '' : scope.value;
  }

  function shownFilms() {
    if (scope.value === PICKED) return pickedFilms;
    const genre = chosenGenre();
    return genre ? films.filter((film) => genresOf(film).includes(genre)) : films;
  }

  function draw() {
    const list = shownFilms();
    const today = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
    const genre = chosenGenre();
    const parts = [
      make('h1', '', genre ? 'My Watchlist: ' + genre : 'My Watchlist'),
      make('p', 'sheet-meta', countText(list.length) + ' · ' + today
        + (scope.value === BY_GENRE ? ' · A title with several genres appears under each one' : ''))
    ];
    if (scope.value === BY_GENRE) {
      counts.forEach(([name, number]) => parts.push(heading(name, number), filmGrid(films.filter((film) => genresOf(film).includes(name)))));
      const others = films.filter((film) => !genresOf(film).length);
      if (others.length) parts.push(heading('Other', others.length), filmGrid(others));
    } else {
      parts.push(filmGrid(list));
    }
    const site = make('a', '', 'www.praxwow.com');
    site.href = 'https://www.praxwow.com/2026/09/cinelenz-chrome-extension-for-instant.html';
    const foot = make('p', 'sheet-foot', 'Made with CineLenz by PraxWow, ', site, '. Ratings are from the day each title was last looked up.');
    if (list.some((film) => /tmdb/i.test(film.source || '') || /tmdb\.org/.test(film.poster || ''))) {
      foot.append(' This product uses the TMDB API but is not endorsed or certified by TMDB.');
    }
    parts.push(foot);
    sheet.replaceChildren(...parts);
    // Chrome suggests the page title as the PDF's file name.
    document.title = fileName();
    status.textContent = '';
  }

  function fileName() {
    const now = new Date();
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    const part = scope.value === PICKED ? 'Selected' : chosenGenre().replace(/[^\p{L}\d]+/gu, '-');
    return ['CineLenz-Watchlist', part, date].filter(Boolean).join('-');
  }

  // ─── Saving ────────────────────────────────────────────
  async function whileBusy(task) {
    [htmlButton, pdfButton, scope].forEach((control) => { control.disabled = true; });
    try {
      await task();
    } catch (err) {
      status.textContent = 'That did not work (' + ((err && err.message) || 'unknown') + '). Please try again.';
    }
    [htmlButton, pdfButton, scope].forEach((control) => { control.disabled = false; });
  }

  // A small copy of a poster, written into the file itself so the list keeps
  // its pictures without a connection.
  async function smallPoster(url) {
    const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(String(res.status));
    const bitmap = await createImageBitmap(await res.blob());
    const canvas = document.createElement('canvas');
    canvas.width = 168;
    canvas.height = Math.min(336, Math.max(1, Math.round((bitmap.height / bitmap.width) * canvas.width)));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas.toDataURL('image/jpeg', 0.82);
  }

  async function saveHtml() {
    const urls = [...new Set(shownFilms().map(posterLink).filter(Boolean))];
    const pictures = new Map();
    let done = 0;
    const next = urls.values();
    const worker = async () => {
      for (const url of next) { // the workers share one queue
        try { pictures.set(url, await smallPoster(url)); } catch { /* that title goes without a picture */ }
        done += 1;
        status.textContent = 'Adding posters: ' + done + ' of ' + urls.length;
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));

    const css = await (await fetch(document.getElementById('sheetStyles').href)).text();
    const copy = sheet.cloneNode(true);
    copy.removeAttribute('id');
    copy.querySelectorAll('img').forEach((img) => {
      const picture = pictures.get(img.getAttribute('src'));
      img.removeAttribute('referrerpolicy');
      if (picture) img.src = picture;
      else img.replaceWith(make('div', 'film-poster'));
    });
    const page = document.implementation.createHTMLDocument(sheet.querySelector('h1').textContent);
    page.documentElement.lang = 'en';
    const charset = page.createElement('meta');
    charset.setAttribute('charset', 'UTF-8');
    const viewport = page.createElement('meta');
    viewport.name = 'viewport';
    viewport.content = 'width=device-width, initial-scale=1';
    const style = page.createElement('style');
    style.textContent = css;
    page.head.prepend(charset, viewport);
    page.head.append(style);
    page.body.append(copy);

    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['<!DOCTYPE html>\n' + page.documentElement.outerHTML], { type: 'text/html' }));
    link.download = fileName() + '.html';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    const missing = urls.length - pictures.size;
    status.textContent = 'Saved to your Downloads folder.' + (missing ? ' ' + missing + (missing === 1 ? ' poster' : ' posters') + ' could not be added.' : '');
  }

  async function savePdf() {
    status.textContent = 'Loading posters...';
    const waiting = [...sheet.querySelectorAll('img[src]')].map((img) => img.decode().catch(() => {}));
    await Promise.race([Promise.all(waiting), new Promise((resolve) => setTimeout(resolve, 20000))]);
    status.textContent = '';
    window.print();
  }

  // ─── Start ─────────────────────────────────────────────
  if (pickedFilms.length) scope.append(new Option('Selected titles (' + pickedFilms.length.toLocaleString() + ')', PICKED));
  scope.append(new Option('All titles (' + films.length.toLocaleString() + ')', ''));
  if (counts.length) {
    scope.append(new Option('Grouped by genre', BY_GENRE));
    counts.forEach(([name, number]) => scope.append(new Option(name + ' (' + number.toLocaleString() + ')', name)));
  }
  const wanted = asked.get('genre');
  if (counts.some(([name]) => name === wanted)) scope.value = wanted;
  scope.addEventListener('change', draw);
  htmlButton.addEventListener('click', () => whileBusy(saveHtml));
  pdfButton.addEventListener('click', () => whileBusy(savePdf));
  draw();
  if (!films.length) {
    sheet.append(make('p', '', 'Your Watchlist is empty. Save a film from its card first.'));
    htmlButton.disabled = pdfButton.disabled = true;
  }
})();
