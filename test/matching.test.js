// Run with: npm test (no network access or Spotify credentials required)
//
// Tests the REAL matching code: it is extracted from frontend/spotify.js (the block
// between the @akon-matching markers), so this can't drift from what the browser runs.

const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../frontend/spotify.js'), 'utf8');
const m = src.match(/\/\/ @akon-matching-start[^\n]*\n([\s\S]*?)\/\/ @akon-matching-end/);
if (!m) {
  console.error('Could not find @akon-matching markers in frontend/spotify.js');
  process.exit(1);
}
const { parseQuery, scoreCandidate, isJunkTrack, rankCandidates } = new Function(
  m[1] + '\nreturn { parseQuery, scoreCandidate, isJunkTrack, rankCandidates };'
)();

// Mirrors searchTrack's ranking step for a pool of candidates.
function bestMatch(rawQuery, candidates) {
  const q = parseQuery(rawQuery);
  const entries = candidates.map((c) => ({ c, track: c, score: scoreCandidate(q, c), junk: isJunkTrack(c, q) }));
  return { cleanedQuery: q.tokens.join(' '), ranked: rankCandidates(entries) };
}

const T = (name, artist, extra = {}) => ({ name, artists: [{ name: artist }], ...extra });

// ---- Mock Spotify search pools ----
const believerPool = [
  T('Believer', 'Imagine Dragons'),
  T('Believer (Remix)', 'Imagine Dragons'),
  T('Sahiba', 'Jasleen Royal'),
  T('Whatever It Takes', 'Imagine Dragons')
];
const noisyPool = [T('Sahiba', 'Jasleen Royal'), T('Tera Ban Jaunga', 'Akhil Sachdeva'), T('Kesariya', 'Arijit Singh')];

// The reported bug: karaoke/cover tracks contain every query word ("by", "kanye", "west").
// Listed FIRST on purpose, so a pass can't come from pool order.
const strongerPool = () => [
  T('Stronger (Made Famous By Kanye West)', 'Karaoke Hit Factory'),
  T('Stronger - Tribute to Kanye West', 'Kanye West Tribute Band'),
  T('Stronger', 'Kelly Clarkson'),
  T('Stronger', 'Britney Spears'),
  T('Stronger (Live)', 'Kanye West'),
  T('Stronger', 'Kanye West')
];
// Same pool with popularity (Development Mode may omit it; both cases must work).
const withPop = (pool, pops) => pool.map((t, i) => ({ ...t, popularity: pops[i] }));

const standByMePool = [T('Stand', 'R.E.M.'), T('Stand By Me', 'Ben E. King'), T('Stand By Me (Karaoke Version)', 'Karaoke Kings')];

const tests = [
  { query: 'play believer', pool: believerPool, expectName: 'Believer', expectArtist: 'Imagine Dragons' },
  { query: 'believer', pool: believerPool, expectName: 'Believer', expectArtist: 'Imagine Dragons' },
  { query: 'ye sahiba tune kya kiya', pool: noisyPool, expectName: 'Sahiba', expectArtist: 'Jasleen Royal' },
  { query: 'ye tune kya kiya', pool: noisyPool, expectName: null, expectArtist: null }, // all fillers: just must not crash

  // --- Regression: "Akon play stronger by kanye west" ---
  { query: 'stronger by kanye west', pool: strongerPool(), expectName: 'Stronger', expectArtist: 'Kanye West' },
  { query: 'stronger kanye west', pool: strongerPool(), expectName: 'Stronger', expectArtist: 'Kanye West' },
  { query: 'stronger by kanye west', pool: withPop(strongerPool(), [5, 2, 60, 55, 40, 85]), expectName: 'Stronger', expectArtist: 'Kanye West' },
  // Popularity must never override the artist the user asked for (Kelly is the most popular here).
  { query: 'stronger by kanye west', pool: withPop(strongerPool(), [5, 2, 99, 90, 40, 30]), expectName: 'Stronger', expectArtist: 'Kanye West' },

  // --- "by" inside a title must not break plain requests ---
  { query: 'stand by me', pool: standByMePool, expectName: 'Stand By Me', expectArtist: 'Ben E. King' },
  { query: 'stand by me by ben e king', pool: standByMePool, expectName: 'Stand By Me', expectArtist: 'Ben E. King' },

  // --- Explicitly asking for karaoke still works ---
  { query: 'stronger karaoke', pool: strongerPool(), expectName: 'Stronger (Made Famous By Kanye West)', expectArtist: 'Karaoke Hit Factory' },

  // --- Only junk available: still returns something (never empty) ---
  { query: 'obscure song by nobody', pool: [T('Obscure Song (Karaoke Version)', 'Karaoke Kings')], expectName: 'Obscure Song (Karaoke Version)', expectArtist: 'Karaoke Kings' }
];

let allPass = true;
for (const t of tests) {
  const { cleanedQuery, ranked } = bestMatch(t.query, t.pool);
  const top = ranked[0];
  console.log(`Query: "${t.query}" -> cleaned: "${cleanedQuery}"`);
  console.log('  Ranked:', ranked.map((r) => `${r.c.name} (${r.c.artists[0].name})${r.junk ? ' [junk]' : ''} = ${r.score.toFixed(2)}`).join(' | '));
  let pass;
  if (t.expectName) {
    pass = top.c.name === t.expectName && top.c.artists[0].name === t.expectArtist;
    console.log(`  Expect top = "${t.expectName}" by ${t.expectArtist} -> ${pass ? 'PASS' : 'FAIL'}`);
  } else {
    pass = ranked.length > 0 && typeof top.score === 'number';
    console.log(`  (all-filler edge case: graceful fallback) -> ${pass ? 'PASS' : 'FAIL'}`);
  }
  if (!pass) allPass = false;
  console.log('');
}
console.log(allPass ? 'ALL TESTS PASSED' : 'SOME TESTS FAILED');
process.exit(allPass ? 0 : 1);
