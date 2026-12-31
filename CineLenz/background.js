// CineLenz background service worker: screenshots, picture downloads, Gemini
// calls, the offline OCR page and the right-click menu.

// Used when no model has been chosen, and as the fallback when the chosen one
// has been retired or isn't offered to the user's Google account.
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta/models';
const MAX_POSTER_BYTES = 20 * 1024 * 1024;

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.get(['darkMode'], (res) => {
    if (res.darkMode === undefined) chrome.storage.sync.set({ darkMode: true });
  });
});

// Every request is answered asynchronously; a handler either resolves with the
// reply or throws, which becomes { error }.
const HANDLERS = {
  captureTab: (request, sender) => captureTab(sender.tab.windowId),
  fetchImage: (request) => fetchImageAsDataUrl(request.url),
  listGeminiModels: (request) => listGeminiModels(request.apiKey),
  geminiOcr: (request) => geminiOcr(request),
  ensureOcrReady: () => askOcrPage({ action: 'ocrEnsureReady' }),
  ocrRecognize: (request) => askOcrPage({ action: 'ocrRecognize', imageDataUrl: request.imageDataUrl })
};

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || request.target || !Object.hasOwn(HANDLERS, request.action)) return false;
  Promise.resolve()
    .then(() => HANDLERS[request.action](request, sender))
    .then((result) => sendResponse(result || {}))
    .catch((err) => sendResponse({ error: (err && err.message) || 'Something went wrong.' }));
  return true; // keep the channel open for the async reply
});

// ─── Screenshot ─────────────────────────────────────────────────────
async function captureTab(windowId) {
  try {
    return { dataUrl: await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }) };
  } catch (err) {
    // Chrome allows two captures per second; wait and try once more.
    if (!/MAX_CAPTURE/i.test((err && err.message) || '')) throw err;
    await new Promise((resolve) => setTimeout(resolve, 700));
    return { dataUrl: await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }) };
  }
}

// ─── Right-clicked poster: download the original picture ────────────
async function fetchImageAsDataUrl(url) {
  if (!/^https?:\/\//i.test(url || '')) throw new Error('This picture has no web address.');
  const res = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('The picture could not be downloaded (' + res.status + ').');
  const blob = await res.blob();
  if (!/^image\//i.test(blob.type)) throw new Error('That address is not a picture.');
  if (blob.size > MAX_POSTER_BYTES) throw new Error('The picture is too large.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  }
  return { dataUrl: 'data:' + blob.type + ';base64,' + btoa(binary) };
}

// ─── Gemini ─────────────────────────────────────────────────────────
// The key travels in a header, so it never appears in a web address.
async function callGemini(path, apiKey, body) {
  let res;
  try {
    res = await fetch(GEMINI_API + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-goog-api-key': apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch {
    throw new Error('Gemini could not be reached.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  const detail = String((data && data.error && data.error.message) || '');
  if (!res.ok || !data || data.error) {
    const err = new Error(detail || 'Gemini is not responding right now.');
    if (res.status === 429) err.message = 'Your Gemini limit is used up for now.';
    else if (/api key|unauthenticated|permission/i.test(detail)) err.message = 'Google did not accept your Gemini key.';
    else if (res.status === 404 || /model.*(not found|no longer|not supported)/i.test(detail)) {
      err.message = 'This Gemini model is not available on your Google account. Choose another one in Settings.';
      err.modelMissing = true;
    }
    throw err;
  }
  return data;
}

// Fetches the live model list from the caller's own Gemini account so the
// dropdown stays accurate as Google adds, renames or retires models. The API
// doesn't say which models are free, so this only filters down to text models
// that can read a poster.
async function listGeminiModels(apiKey) {
  if (!apiKey) throw new Error('No Gemini API key is configured.');
  const data = await callGemini('?pageSize=1000', apiKey);
  const EXCLUDE = /embedding|aqa|tts|image|imagen|veo|lyria|live|audio|computer-use|robotics|-vision-|learnlm/i;
  const models = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => (m.name || '').replace(/^models\//, ''))
    .filter((id) => id && !EXCLUDE.test(id))
    .filter((id, idx, arr) => arr.indexOf(id) === idx);

  // Flash-Lite (cheapest, highest free quota) first, then Flash, then Pro,
  // newest first within each group.
  const rank = (id) => (/flash-lite/.test(id) ? 0 : /flash/.test(id) ? 1 : /pro/.test(id) ? 2 : 3);
  models.sort((a, b) => rank(a) - rank(b) || b.localeCompare(a));
  return { models };
}

// Two things matter more than prompt wording for stylized 3D/curvy logo fonts:
// (1) letting the model briefly reason about letterform shapes before
// committing, and (2) giving it more than one shot. A single best guess on a
// heavily stylized title is often *close* but not exact, so asking for ranked
// alternates and trying each one against the movie database dramatically
// improves the hit rate.
const GEMINI_PROMPT = 'You are reading the title text off a movie or TV show ' +
  'poster/thumbnail. The title may use a highly stylized, decorative, ' +
  'curvy, warped, embossed, metallic, or 3D-rendered font where letters ' +
  'are distorted, merged, overlapped, or replaced with numbers/symbols ' +
  '(common in movie logos). Look closely at each letterform\'s shape, ' +
  'not just its color or texture. Ignore taglines, cast names, ratings, ' +
  'release dates, and studio logos.\n\n' +
  'First, briefly reason step-by-step about what the title says on a line ' +
  'starting with "REASONING:". Then, on the final lines, output up to 3 ' +
  'ranked guesses for the exact title text, most confident first, one per ' +
  'line, each starting with "GUESS:" and nothing else on that line ' +
  '(no numbering, quotes, or punctuation added). If you truly cannot make ' +
  'out any title text at all, output a single line: GUESS: NONE';

async function geminiOcr({ imageDataUrl, apiKey, model }) {
  if (!apiKey) throw new Error('No Gemini API key is configured.');
  const mimeMatch = /^data:([^;]+);base64,/.exec(imageDataUrl || '');
  const body = {
    contents: [{
      parts: [
        { text: GEMINI_PROMPT },
        { inline_data: { mime_type: mimeMatch ? mimeMatch[1] : 'image/png', data: (imageDataUrl || '').split(',')[1] || '' } }
      ]
    }],
    // The limit covers the model's hidden "thinking" as well as its answer, so
    // it has to be generous: a small one returns an empty reply.
    generationConfig: { maxOutputTokens: 4096 }
  };

  const chosen = model || DEFAULT_GEMINI_MODEL;
  let data;
  let notice = '';
  try {
    data = await callGemini('/' + chosen + ':generateContent', apiKey, body);
  } catch (err) {
    if (!err.modelMissing || chosen === DEFAULT_GEMINI_MODEL) throw err;
    data = await callGemini('/' + DEFAULT_GEMINI_MODEL + ':generateContent', apiKey, body);
    notice = chosen + ' is not available on your Google account, so CineLenz used ' + DEFAULT_GEMINI_MODEL + '.';
  }

  const candidate = (data.candidates || [])[0] || {};
  const raw = ((candidate.content && candidate.content.parts) || [])
    .filter((part) => !part.thought)
    .map((part) => part.text || '')
    .join('\n')
    .trim();
  const guesses = raw.split('\n')
    .map((line) => line.trim())
    .filter((line) => /^GUESS:/i.test(line))
    .map((line) => line.replace(/^GUESS:/i, '').trim())
    .filter((line) => line && !/^NONE$/i.test(line));

  // The model skipped the GUESS: format. A short reply is still the title; a
  // long one is just its reasoning, which is no use as a search.
  if (!guesses.length && raw && raw.length <= 80 && !/^(GUESS:\s*)?NONE$/i.test(raw) && !/^REASONING:/i.test(raw)) guesses.push(raw);
  if (!guesses.length && candidate.finishReason === 'MAX_TOKENS') throw new Error('Gemini stopped before giving a title.');
  return { guesses: guesses.slice(0, 3), notice };
}

// ─── Offline OCR page ───────────────────────────────────────────────
// Local (offline) OCR must run inside an offscreen document rather than the
// content script: content scripts execute in the *page's* origin, where Chrome
// blocks workers from a chrome-extension:// script. An offscreen document is an
// extension-owned page, so the engine can run there and we relay messages to it.
async function askOcrPage(message) {
  await ensureOffscreenDocument();
  const result = await chrome.runtime.sendMessage({ target: 'imdbLensOffscreen', ...message });
  return result || { error: 'No response from the OCR engine.' };
}

let ensureOffscreenPromise = null;

function ensureOffscreenDocument() {
  // Guard the whole check-then-create sequence behind a single shared promise
  // set up-front (synchronously), so two OCR requests arriving back-to-back
  // can't both see "no document yet" and both call createDocument().
  if (!ensureOffscreenPromise) {
    ensureOffscreenPromise = (async () => {
      const existingContexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (existingContexts.length > 0) return;
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS'],
        justification: 'Run the bundled PP-OCR engine (ONNX Runtime Web) to read movie poster titles offline.'
      });
    })().catch((err) => {
      ensureOffscreenPromise = null; // allow retry on failure
      throw err;
    });
  }
  return ensureOffscreenPromise;
}

// ─── Right-click menu ───────────────────────────────────────────────
// Works on selected text and on pictures, regardless of the "Select-Text
// Rating Lookup" toggle, which only controls the floating Rate button.
const MENU_TEXT_ID = 'cinelenz-lookup';
const MENU_POSTER_ID = 'cinelenz-poster';

chrome.runtime.onInstalled.addListener(() => {
  // removeAll first so an update/reload can never leave a duplicate entry.
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU_TEXT_ID, title: 'CineLenz: Get rating for "%s"', contexts: ['selection'] });
    chrome.contextMenus.create({ id: MENU_POSTER_ID, title: 'CineLenz: Get rating from this poster', contexts: ['image'] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id === undefined) return;
  if (info.menuItemId === MENU_TEXT_ID) sendToPage(tab.id, { action: 'contextMenuLookup', text: info.selectionText || '' });
  if (info.menuItemId === MENU_POSTER_ID) sendToPage(tab.id, { action: 'posterLookup', srcUrl: info.srcUrl || '' });
});

async function sendToPage(tabId, message) {
  try {
    await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch {
    // Tabs that were already open when the extension was installed or reloaded
    // have no working content script yet: inject it, give it a moment to load
    // its settings, then try once more.
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css', 'suggest.css'] });
      await chrome.scripting.executeScript({ target: { tabId }, files: ['films.js', 'content.js', 'suggest.js'] });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
    } catch (injectErr) {
      // Restricted pages (chrome://, the Web Store, PDF viewer...) can't be scripted.
      console.warn('[CineLenz] Could not start a lookup on this page:', injectErr && injectErr.message);
    }
  }
}
