/**
 * SpotifyController
 * Handles the Spotify Web Playback SDK (in-browser player device) and
 * the Spotify Web API (search + playback control).
 *
 * IMPORTANT: This ONLY controls playback on the Web Playback SDK device
 * created in this browser tab. It never touches the Spotify desktop app.
 *
 * Note: this module is named "SpotifyController" (not "Spotify") to avoid
 * clashing with the global `Spotify` object injected by the SDK script.
 *
 * v2 (post-audit) changes:
 *  - Fixed a race condition where window.onSpotifyWebPlaybackSDKReady could
 *    fire before init() was called, silently dropping the ready event.
 *  - Explicitly transfers playback to this browser device on ready, with
 *    retry/backoff, so the device reliably shows up as active.
 *  - pause/resume/next/previous/volume now prefer the SDK player's own
 *    methods (scoped to this exact device) with a Web API fallback, instead
 *    of relying solely on device_id query params against "the active device".
 *  - Search now normalizes/cleans noisy or transliterated queries, tries
 *    several fallback phrasings, and scores candidates instead of blindly
 *    taking Spotify's #1 raw search result.
 */
const SpotifyController = (() => {
  // ---- Shared lightweight debug logger (also used by voice.js / app.js) ----
  window.AkonDebug =
    window.AkonDebug ||
    {
      logs: [],
      log(msg, level = 'info') {
        const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
        this.logs.push(line);
        if (this.logs.length > 60) this.logs.shift();
        const fn = console[level] ? console[level] : console.log;
        fn.call(console, `[Akon] ${msg}`);
        const panel = document.getElementById('debugLog');
        if (panel && !panel.classList.contains('hidden')) {
          panel.textContent = this.logs.join('\n');
        }
      }
    };
  const log = (msg, level) => window.AkonDebug.log(msg, level);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let player = null;
  let deviceId = null;
  let deviceActivated = false;
  let accessToken = null;
  let onStateChangeCallback = null;

  // --- Fix: race condition on SDK readiness ---
  // window.onSpotifyWebPlaybackSDKReady is called by the externally-loaded
  // spotify-player.js script ONCE, whenever its internal setup finishes.
  // That can happen before our app code ever calls init() (e.g. while we're
  // still awaiting the /auth/status check). Previously this callback was
  // defined *inside* init(), so if the SDK fired first, the callback was
  // undefined and the whole player silently never initialized — this is
  // the root cause of "Akon Web Player doesn't show up as a device".
  //
  // Fix: define the global callback immediately (at script-parse time,
  // before any async work happens), and use a small flag/queue so it works
  // no matter which of (SDK ready, init() called) happens first.
  let sdkReady = false;
  let pendingInit = null;

  window.onSpotifyWebPlaybackSDKReady = () => {
    sdkReady = true;
    log('Spotify Web Playback SDK loaded');
    if (pendingInit) {
      const { onReady, onStateChange } = pendingInit;
      pendingInit = null;
      createPlayer(onReady, onStateChange);
    }
  };

  async function getToken() {
    const res = await fetch('/auth/token');
    if (!res.ok) throw new Error('not_logged_in');
    const data = await res.json();
    accessToken = data.access_token;
    return accessToken;
  }

  /**
   * Public entry point. Safe to call before or after the SDK script has
   * finished loading — see race-condition fix above.
   */
  function init(onReady, onStateChange) {
    if (sdkReady) {
      createPlayer(onReady, onStateChange);
    } else {
      pendingInit = { onReady, onStateChange };
    }
  }

  async function createPlayer(onReady, onStateChange) {
    onStateChangeCallback = onStateChange;
    await getToken();

    player = new Spotify.Player({
      name: 'Akon Web Player',
      getOAuthToken: (cb) => {
        getToken().then(cb).catch((err) => log(`getOAuthToken failed: ${err.message}`, 'error'));
      },
      volume: 0.7
    });

    player.addListener('ready', ({ device_id }) => {
      deviceId = device_id;
      deviceActivated = false;
      log(`Akon Web Player ready (device ${device_id})`);

      // Report the device id to the backend purely for the /auth/debug panel.
      fetch('/auth/device', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id })
      }).catch(() => {});

      // Explicitly transfer playback here so this device is marked ACTIVE,
      // not just "available". Without this, the first play command usually
      // still works (Spotify auto-activates on play), but subsequent
      // pause/next/previous calls can behave inconsistently if some other
      // Spotify Connect device is (or later becomes) the active one.
      transferPlaybackHere();

      if (onReady) onReady(device_id);
    });

    player.addListener('not_ready', ({ device_id }) => {
      deviceActivated = false;
      log(`Akon Web Player went offline (device ${device_id})`, 'warn');
    });

    player.addListener('initialization_error', ({ message }) => log(`SDK init error: ${message}`, 'error'));
    player.addListener('authentication_error', ({ message }) => log(`SDK auth error: ${message}`, 'error'));
    player.addListener('account_error', ({ message }) =>
      log(`SDK account error (Spotify Premium required): ${message}`, 'error')
    );

    player.addListener('player_state_changed', (state) => {
      if (state && onStateChangeCallback) onStateChangeCallback(state);
    });

    player.connect();
  }

  // ---- Web API request helper with basic error visibility + retry ----
  async function apiRequest(url, options = {}, retriesLeft = 1) {
    if (!accessToken) await getToken();

    let res;
    try {
      res = await fetch(url, {
        ...options,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...(options.headers || {})
        }
      });
    } catch (err) {
      log(`Network error calling ${options.method || 'GET'} ${url}: ${err.message}`, 'error');
      throw err;
    }

    if (!res.ok && res.status !== 204) {
      const bodyText = await res.text().catch(() => '');
      log(`${options.method || 'GET'} ${url} -> ${res.status} ${bodyText}`.slice(0, 300), 'warn');

      if ((res.status === 429 || res.status >= 500) && retriesLeft > 0) {
        await sleep(400);
        return apiRequest(url, options, retriesLeft - 1);
      }
    }

    return res;
  }

  // ---- Device activation (fixes "device not showing" / race conditions) ----
  async function transferPlaybackHere(retriesLeft = 3, delay = 400) {
    if (!deviceId) return false;

    try {
      const res = await apiRequest('https://api.spotify.com/v1/me/player', {
        method: 'PUT',
        body: JSON.stringify({ device_ids: [deviceId], play: false })
      });

      if (res.ok || res.status === 204) {
        deviceActivated = true;
        log('Playback transferred to Akon Web Player');
        return true;
      }

      throw new Error(`transfer returned status ${res.status}`);
    } catch (err) {
      log(`Playback transfer attempt failed: ${err.message}`, 'warn');
      if (retriesLeft > 0) {
        await sleep(delay);
        return transferPlaybackHere(retriesLeft - 1, delay * 2);
      }
      log('Giving up on playback transfer after 3 attempts — will still try to play', 'error');
      return false;
    }
  }

  async function ensureActiveDevice() {
    if (!deviceId) {
      log('No Akon Web Player device yet — is the SDK connected?', 'warn');
      return false;
    }
    if (deviceActivated) return true;
    return transferPlaybackHere();
  }

  // ---- Search: normalization + fuzzy scoring ----
  // Common filler words that speech recognition tends to pick up around a
  // song request, in English and Hinglish/transliterated Hindi, which were
  // previously being sent straight through to Spotify's search and hurting
  // relevance (e.g. "ye tune kya kiya" confusing the raw-text search).
  // @akon-matching-start (pure logic; test/matching.test.js loads this block from here)
  const FILLER_WORDS = new Set([
    'the', 'a', 'an', 'please', 'song', 'track', 'music', 'of', 'video', 'akon',
    'ye', 'yeh', 'vo', 'voh', 'wo', 'woh', 'tune', 'tu', 'kya', 'kiya', 'kia',
    'gaana', 'gana', 'bajao', 'bajado', 'sunao', 'chalao', 'chala', 'de', 'do',
    'dedo', 'plzz', 'pls', 'plz'
  ]);

  function normalizeToken(t) {
    return t
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // strip diacritics
      .replace(/[^a-z0-9]/gi, '')
      .toLowerCase();
  }

  function tokenize(str) {
    return String(str || '')
      .split(/\s+/)
      .map(normalizeToken)
      .filter(Boolean);
  }

  function stripFillers(tokens) {
    const cleaned = tokens.filter((t) => !FILLER_WORDS.has(t));
    return cleaned.length ? cleaned : tokens; // never reduce to nothing
  }

  function levenshtein(a, b) {
    const m = a.length;
    const n = b.length;
    if (!m) return n;
    if (!n) return m;

    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;

    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] =
          a[i - 1] === b[j - 1]
            ? dp[i - 1][j - 1]
            : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
      }
    }
    return dp[m][n];
  }

  function stringSimilarity(a, b) {
    if (!a.length && !b.length) return 1;
    const dist = levenshtein(a, b);
    return 1 - dist / Math.max(a.length, b.length, 1);
  }

  // ---- Junk detection: karaoke / tribute / "made famous by" / cover results ----
  // These often contain every word of the query (e.g. "Stronger (Made Famous By
  // Kanye West)") and used to outrank the real track. They are demoted below any
  // real result, but kept as a last resort so an obscure song never returns nothing.
  const JUNK_RE = /\b(karaoke|tributes?|made famous|originally performed|in the style of|backing track|cover version|covered by|renditions?)\b|[\(\[][^\)\]]*\bcover\b[^\)\]]*[\)\]]/i;
  const JUNK_WANTED_RE = /\b(karaoke|tributes?|covers?|covered|made famous|originally performed|style of|backing|renditions?)\b/i;

  function isJunkTrack(track, q) {
    if (q && q.allowJunk) return false; // the user explicitly asked for one
    const hay = [track.name, (track.artists || []).map((a) => a.name).join(' '), track.album && track.album.name].join(' ');
    return JUNK_RE.test(hay);
  }

  // Drops "(feat. X)", "[Remastered]" and " - Live" style suffixes for title comparison.
  function cleanTitleTokens(name) {
    const stripped = String(name || '')
      .replace(/\s*[\(\[][^\)\]]*[\)\]]/g, '')
      .replace(/\s+-\s+.*$/, '');
    const t = tokenize(stripped);
    return t.length ? t : tokenize(name);
  }

  // Cleans the query and, when it reads "<title> by <artist>", splits it. The LAST
  // "by" is used so titles like "stand by me by ben e king" still work; scoring also
  // keeps the un-split reading, so "stand by me" alone is not misread as artist "me".
  function parseQuery(rawQuery) {
    const tokens = stripFillers(tokenize(rawQuery));
    const q = { raw: rawQuery, tokens, title: null, artist: null, allowJunk: JUNK_WANTED_RE.test(String(rawQuery || '')) };
    const i = tokens.lastIndexOf('by');
    if (i > 0 && i < tokens.length - 1) {
      q.title = tokens.slice(0, i);
      q.artist = tokens.slice(i + 1);
    }
    return q;
  }

  function scoreCandidate(q, track) {
    const nameTokens = tokenize(track.name);
    const titleTokens = cleanTitleTokens(track.name);
    const artistTokens = tokenize((track.artists || []).map((a) => a.name).join(' '));
    // Spotify's Development Mode responses may omit popularity, so it is optional.
    const pop = typeof track.popularity === 'number' ? track.popularity / 100 : null;

    // Reading A: the whole query against title + artist (original scoring).
    const overlap = q.tokens.filter((t) => [...titleTokens, ...artistTokens].includes(t)).length;
    const overlapRatio = q.tokens.length ? overlap / q.tokens.length : 0;
    const strSim = stringSimilarity(q.tokens.join(' '), titleTokens.join(' '));
    let full = overlapRatio * 0.65 + strSim * 0.35;
    const artistBoost = q.tokens.some(
      (t) => t.length >= 3 && artistTokens.some((at) => at.includes(t) || t.includes(at))
    );
    if (artistBoost) full = Math.min(1, full + 0.15);

    // Reading B: "<title> by <artist>" — title similarity + how many artist words match.
    let split = 0;
    if (q.title) {
      const tSim = stringSimilarity(q.title.join(' '), titleTokens.join(' '));
      const aHit =
        q.artist.filter((t) => artistTokens.some((at) => at === t || (t.length >= 4 && at.includes(t)))).length /
        q.artist.length;
      split = tSim * 0.5 + aHit * 0.5;
    }

    let score = Math.max(full, split);
    if (nameTokens.length > titleTokens.length) score -= 0.03; // plain title beats "(Remix)" / "- Live" on ties
    if (pop !== null) score += pop * 0.05;                     // popularity: tie-breaker only
    if (isJunkTrack(track, q)) score *= 0.4;                   // defense in depth for score-only readers
    return score;
  }

  // Non-junk first (best score first), then junk as a last resort.
  function rankCandidates(entries) {
    const sorted = [...entries].sort((a, b) => b.score - a.score);
    return sorted.filter((e) => !e.junk).concat(sorted.filter((e) => e.junk));
  }
  // @akon-matching-end

  /**
   * Cleans a noisy/transliterated voice query, tries several fallback
   * phrasings against Spotify search, scores every candidate seen across
   * all attempts, and returns the best one (or null if nothing was found
   * at all). Always logs the top-3 candidates + scores for debugging.
   */
  async function searchTrack(rawQuery) {
    const originalTokens = tokenize(rawQuery);
    const q = parseQuery(rawQuery);
    const cleanedTokens = q.tokens;

    const attempts = [cleanedTokens.join(' ')];
    for (let n = cleanedTokens.length - 1; n >= 1; n--) {
      attempts.push(cleanedTokens.slice(0, n).join(' '));
    }
    const rawLower = String(rawQuery || '').trim().toLowerCase();
    if (rawLower && !attempts.includes(rawLower)) attempts.push(rawLower);

    // Structured query first ("track:x artist:y"); the plain phrasings above stay as fallbacks.
    if (q.title) attempts.unshift(`track:"${q.title.join(' ')}" artist:"${q.artist.join(' ')}"`);

    const seen = new Map(); // track id -> { track, score, junk }

    for (const attemptQuery of attempts) {
      if (!attemptQuery) continue;

      let data;
      try {
        const res = await apiRequest(
          `https://api.spotify.com/v1/search?q=${encodeURIComponent(attemptQuery)}&type=track&limit=10`
        );
        data = await res.json();
      } catch (err) {
        log(`Search failed for "${attemptQuery}": ${err.message}`, 'warn');
        continue;
      }

      const items = (data.tracks && data.tracks.items) || [];
      for (const track of items) {
        if (seen.has(track.id)) continue;
        seen.set(track.id, { track, score: scoreCandidate(q, track), junk: isJunkTrack(track, q) });
      }

      const bestSoFar = rankCandidates([...seen.values()])[0];
      if (bestSoFar && !bestSoFar.junk && bestSoFar.score >= 0.6) break; // confident enough, stop early for speed
    }

    const ranked = rankCandidates([...seen.values()]);

    if (!ranked.length) {
      log(`No search results found at all for "${rawQuery}"`, 'warn');
      return null;
    }

    const top3 = ranked
      .slice(0, 3)
      .map((r) => `${r.track.name} — ${r.track.artists.map((a) => a.name).join(', ')} (${r.score.toFixed(2)}${r.junk ? ', junk' : ''}${typeof r.track.popularity === 'number' ? ', pop ' + r.track.popularity : ''})`)
      .join(' | ');
    log(`Search "${rawQuery}" -> ${top3}`);

    if (ranked[0].score < 0.3) {
      log(`Low-confidence match for "${rawQuery}" — picking best available anyway`, 'warn');
    }

    // UI-only read of the score computed above (low-confidence hint). No logic change.
    try {
      const best = ranked[0];
      const imgs = (best.track.album && best.track.album.images) || [];
      window.dispatchEvent(new CustomEvent('akon:match', {
        detail: {
          name: best.track.name,
          artist: best.track.artists.map((a) => a.name).join(', '),
          score: best.score,
          art: imgs.length ? imgs[0].url : null
        }
      }));
    } catch (e) { /* ignore */ }

    return ranked[0].track;
  }

  // ---- Playback control ----
  async function playTrack(uri) {
    await ensureActiveDevice();
    if (!deviceId) {
      log('Cannot play — no active Akon Web Player device', 'error');
      return false;
    }

    const attemptPlay = () =>
      apiRequest(`https://api.spotify.com/v1/me/player/play?device_id=${deviceId}`, {
        method: 'PUT',
        body: JSON.stringify({ uris: [uri], position_ms: 0 })
      });

    let res = await attemptPlay();
    if (!res.ok && res.status !== 204 && res.status !== 202) {
      log(`Play failed (status ${res.status}) — retrying once`, 'warn');
      await sleep(500);
      res = await attemptPlay();
    }

    const ok = res.ok || res.status === 204 || res.status === 202;
    log(ok ? `Playing ${uri}` : `Play failed after retry (status ${res.status})`, ok ? 'info' : 'error');
    return ok;
  }

  async function pause() {
    if (player) {
      try {
        await player.pause();
        log('Paused via SDK');
        return true;
      } catch (err) {
        log(`SDK pause() failed, falling back to Web API: ${err.message}`, 'warn');
      }
    }
    await ensureActiveDevice();
    if (!deviceId) return false;
    const res = await apiRequest(`https://api.spotify.com/v1/me/player/pause?device_id=${deviceId}`, {
      method: 'PUT'
    });
    return res.ok || res.status === 204;
  }

  async function resume() {
    if (player) {
      try {
        await player.resume();
        log('Resumed via SDK');
        return true;
      } catch (err) {
        log(`SDK resume() failed, falling back to Web API: ${err.message}`, 'warn');
      }
    }
    await ensureActiveDevice();
    if (!deviceId) return false;
    const res = await apiRequest(`https://api.spotify.com/v1/me/player/play?device_id=${deviceId}`, {
      method: 'PUT'
    });
    return res.ok || res.status === 204;
  }

  // --- Fix: "Akon next" incorrectly affecting playback / not skipping ---
  // Previously this only hit the Web API `next` endpoint scoped by
  // ?device_id=. If that device wasn't the Connect-API "active" device yet
  // (see transferPlaybackHere above), the call could silently no-op or
  // land on the wrong device. player.nextTrack() talks directly to THIS
  // SDK instance, so it can't be misrouted to another device.
  async function nextTrack() {
    log('Next track requested');
    if (player) {
      try {
        await player.nextTrack();
        log('Skipped to next track via SDK');
        return true;
      } catch (err) {
        log(`SDK nextTrack() failed, falling back to Web API: ${err.message}`, 'warn');
      }
    }
    await ensureActiveDevice();
    if (!deviceId) return false;
    const res = await apiRequest(`https://api.spotify.com/v1/me/player/next?device_id=${deviceId}`, {
      method: 'POST'
    });
    const ok = res.ok || res.status === 204;
    log(ok ? 'Skipped to next track via Web API' : `Next failed (status ${res.status})`, ok ? 'info' : 'error');
    return ok;
  }

  async function previousTrack() {
    if (player) {
      try {
        await player.previousTrack();
        log('Went to previous track via SDK');
        return true;
      } catch (err) {
        log(`SDK previousTrack() failed, falling back to Web API: ${err.message}`, 'warn');
      }
    }
    await ensureActiveDevice();
    if (!deviceId) return false;
    const res = await apiRequest(`https://api.spotify.com/v1/me/player/previous?device_id=${deviceId}`, {
      method: 'POST'
    });
    return res.ok || res.status === 204;
  }

  async function setVolume(percent) {
    const clamped = Math.max(0, Math.min(100, percent));

    if (player) {
      try {
        await player.setVolume(clamped / 100);
        log(`Volume set to ${clamped}% via SDK`);
        return true;
      } catch (err) {
        log(`SDK setVolume() failed, falling back to Web API: ${err.message}`, 'warn');
      }
    }
    await ensureActiveDevice();
    if (!deviceId) return false;
    const res = await apiRequest(
      `https://api.spotify.com/v1/me/player/volume?volume_percent=${clamped}&device_id=${deviceId}`,
      { method: 'PUT' }
    );
    return res.ok || res.status === 204;
  }

  /**
   * Convenience helper: search by (possibly noisy) name and play the best match.
   * Returns the matched track object, or null if nothing was found at all.
   */
  async function playSongByName(name) {
    const track = await searchTrack(name);
    if (!track) return null;
    await playTrack(track.uri);
    return track;
  }

  function getDeviceId() {
    return deviceId;
  }

  return {
    init,
    searchTrack,
    playTrack,
    playSongByName,
    pause,
    resume,
    nextTrack,
    previousTrack,
    setVolume,
    getDeviceId
  };
})();
