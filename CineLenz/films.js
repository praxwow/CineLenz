// Shared by the page script, the popup and the export page: how saved films are
// limited and sorted into genres.
globalThis.CineLenzFilms = globalThis.CineLenzFilms || (() => {
  'use strict';

  const MAX_WATCHLIST = 5000;

  // OMDb and TMDB name the same genres differently.
  const SAME_GENRE = {
    'science fiction': 'Sci-Fi',
    'reality-tv': 'Reality',
    'talk-show': 'Talk Show',
    talk: 'Talk Show'
  };
  const NOT_A_GENRE = new Set(['', 'n/a', 'tv movie', 'short', 'adult']);

  // "Action & Adventure, Science Fiction" → ['Action', 'Adventure', 'Sci-Fi']
  function splitGenres(text) {
    const names = String(text || '').split(/,|&/).map((name) => name.trim())
      .filter((name) => !NOT_A_GENRE.has(name.toLowerCase()))
      .map((name) => SAME_GENRE[name.toLowerCase()] || name);
    return [...new Set(names)];
  }

  function genresOf(film) {
    return Array.isArray(film.genres) ? film.genres.filter((name) => typeof name === 'string' && name) : [];
  }

  // [['Action', 12], ['Comedy', 7], ...], most films first.
  function genreCounts(films) {
    const counts = new Map();
    films.forEach((film) => genresOf(film).forEach((name) => counts.set(name, (counts.get(name) || 0) + 1)));
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  function safeLink(value, hosts) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && hosts.includes(url.hostname) ? url.href : '';
    } catch { return ''; }
  }

  return {
    MAX_WATCHLIST,
    splitGenres,
    genresOf,
    genreCounts,
    filmLink: (film) => safeLink(film.url, ['www.imdb.com', 'www.themoviedb.org']),
    posterLink: (film) => safeLink(film.poster, ['m.media-amazon.com', 'image.tmdb.org'])
  };
})();
