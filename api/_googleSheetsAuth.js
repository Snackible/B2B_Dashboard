import { JWT } from 'google-auth-library';

let client;

// Credentials come from env vars only — never from a committed key file.
// Locally: set GOOGLE_SA_EMAIL / GOOGLE_SA_PRIVATE_KEY in .env.local (gitignored).
// On Vercel: set the same two as Project Environment Variables.
function getClient() {
  if (!client) {
    const email = process.env.GOOGLE_SA_EMAIL;
    const key = (process.env.GOOGLE_SA_PRIVATE_KEY || '').replace(/\\n/g, '\n');
    if (!email || !key) throw new Error('Missing GOOGLE_SA_EMAIL / GOOGLE_SA_PRIVATE_KEY env vars');
    client = new JWT({ email, key, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
  }
  return client;
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// The service account's per-minute read quota is shared across every source
// this dashboard fetches on each page load (~30+ calls — ops/sales/legacy/
// noor/ye/ny/bd/diwali plus sample tiers) and gets tripped under normal use,
// not just heavy load. A 429 here is transient, not a real failure, so retry
// with backoff instead of surfacing it as a dropped/incomplete fetch.
export async function sheetsFetch(path, { retries = 5 } = {}) {
  const { token } = await getClient().getAccessToken();
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (r.ok) return r.json();
    if (r.status === 429 && attempt < retries) {
      await sleep(1000 * 2 ** attempt + Math.random() * 300);
      continue;
    }
    throw new Error(`Sheets API ${r.status}: ${(await r.text()).slice(0, 300)}`);
  }
}

export async function listTabTitles(spreadsheetId) {
  const meta = await sheetsFetch(`${spreadsheetId}?fields=sheets.properties.title`);
  return (meta.sheets || []).map((s) => s.properties.title);
}

// A1 notation requires single-quoting a sheet name that isn't a bare identifier
// (spaces, punctuation, etc.), with any literal ' doubled.
export function quoteSheetName(name) {
  if (/^[A-Za-z0-9_]+$/.test(name)) return name;
  return `'${name.replace(/'/g, "''")}'`;
}

// Large, fast-growing sheets (tens of thousands of rows, appended to live by
// a script) get a truncated `values` array back from values.get with no
// error once the response nears ~4MB — confirmed deterministic, not flaky:
// the exact same range truncates at the exact same row every time, so
// retrying an identical request never recovers the missing rows. Fetch in
// capped row chunks, and for any chunk that comes back short, split it in
// half and recurse until every piece comes back whole.
export async function fetchFullSheetRobust(spreadsheetId, sheetName, { chunkSize = 8000 } = {}) {
  const meta = await sheetsFetch(`${spreadsheetId}?fields=sheets.properties`);
  const props = meta.sheets.find((s) => s.properties.title === sheetName)?.properties;
  if (!props) return [];
  const { rowCount, columnCount } = props.gridProperties;
  const colLetter = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
  const quoted = quoteSheetName(sheetName);
  const col = colLetter(columnCount);

  async function fetchSpan(start, end) {
    const range = `${quoted}!A${start}:${col}${end}`;
    const json = await sheetsFetch(`${spreadsheetId}/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`);
    const rows = json.values || [];
    const wanted = end - start + 1;
    if (rows.length >= wanted || end === start) return rows;
    const mid = start + Math.floor((end - start) / 2);
    const [a, b] = await Promise.all([fetchSpan(start, mid), fetchSpan(mid + 1, end)]);
    return a.concat(b);
  }

  let all = [];
  for (let start = 1; start <= rowCount; start += chunkSize) {
    const end = Math.min(start + chunkSize - 1, rowCount);
    all = all.concat(await fetchSpan(start, end));
  }
  return all;
}

// tabs: { outputKey: actualSheetTabName }
export async function fetchTabs(spreadsheetId, tabs) {
  const entries = Object.entries(tabs);
  const ranges = entries.map(([, name]) => `ranges=${encodeURIComponent(quoteSheetName(name))}`).join('&');
  const json = await sheetsFetch(`${spreadsheetId}/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`);
  const out = {};
  entries.forEach(([key], i) => { out[key] = json.valueRanges[i]?.values || []; });
  return out;
}
