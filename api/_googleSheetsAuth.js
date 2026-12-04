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

export async function sheetsFetch(path) {
  const { token } = await getClient().getAccessToken();
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`Sheets API ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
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
// a script) sometimes return a truncated `values` array from a single
// values.get call with no error — confirmed by retrying the identical
// request and getting a longer result back. Fetch in capped row chunks and
// retry each chunk, keeping the longest response, so the full sheet comes
// back reliably instead of silently missing its most recently written rows.
export async function fetchFullSheetRobust(spreadsheetId, sheetName, { chunkSize = 20000, attempts = 3 } = {}) {
  const meta = await sheetsFetch(`${spreadsheetId}?fields=sheets.properties`);
  const props = meta.sheets.find((s) => s.properties.title === sheetName)?.properties;
  if (!props) return [];
  const { rowCount, columnCount } = props.gridProperties;
  const colLetter = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
  const quoted = quoteSheetName(sheetName);
  let all = [];
  for (let start = 1; start <= rowCount; start += chunkSize) {
    const end = Math.min(start + chunkSize - 1, rowCount);
    const range = `${quoted}!A${start}:${colLetter(columnCount)}${end}`;
    let best = [];
    for (let i = 0; i < attempts; i++) {
      const json = await sheetsFetch(`${spreadsheetId}/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`);
      const rows = json.values || [];
      if (rows.length > best.length) best = rows;
      if (rows.length >= end - start + 1) break; // this chunk came back full; no point retrying
    }
    all = all.concat(best);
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
