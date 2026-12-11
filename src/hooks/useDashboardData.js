import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SHEET_URL, TOTAL_SALES_URL, LEGACY_URL, NOOR_URL, YE_URL, NY_URL, BD_URL, DIWALI_URL, SAMPLES_URL, SAMPLE_TIERS,
} from '../config';
import {
  parseSales, parseMasterLog, parseAds, parseInmails, parsePendingSales, parseCcbd, parseCcbdFestive,
  parsePendingSamples, parseNoor, parseBd, parseRecurring, parseDiwali, parseSamples,
} from '../lib/parsers';

const INITIAL = {
  sales: [], ads: [], inmails: [],
  mlByDate: [], mlByInd: [], mlPrimary: [], mlFollowup: [], mlIndDate: [], noorByDate: [], yeByDate: [], nyByDate: [],
  ccbd: [], ccbdFestive: [], pendingSales: [], pendingSamples: [],
  bd: [], recurring: [], samples: [],
  diwali: { linkedin: [], coldCalls: [], targets: null, tabKeys: [], email: [] },
};

// Each source feeds one or more tabs; a tab's loading banner stays up until every source feeding it settles.
const SOURCES = ['sheet', 'sales', 'legacy', 'noor', 'ye', 'ny', 'bd', 'diwali'];
export const BAR_SOURCES = {
  ov: ['sheet', 'sales', 'legacy'],
  sales: ['sales'],
  mails: ['legacy', 'noor', 'ye', 'ny'],
  ads: ['sheet'],
  inmails: ['sheet'],
  ccbd: ['legacy'],
  pendsales: ['legacy'],
  pend: ['legacy'],
  recurring: ['bd'],
  bd: ['bd'],
  diwali: ['diwali'],
  // "samples" has no source in SOURCES/BAR_SOURCES — it's loaded via its own
  // small-to-large tier loop below, restarted separately by refreshSamples().
};

function getJson(url, signal, { timeout, params = '' } = {}) {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  signal.addEventListener('abort', abort);
  const timer = timeout ? setTimeout(abort, timeout) : null;
  const sep = url.includes('?') ? '&' : '?';
  return fetch(`${url}${sep}t=${Date.now()}${params}`, { cache: 'no-store', redirect: 'follow', signal: ctrl.signal })
    .then((r) => r.json())
    .finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    });
}

export function useDashboardData() {
  const [data, setData] = useState(INITIAL);
  const [pending, setPending] = useState(() => new Set(SOURCES));
  const [status, setStatus] = useState({ text: 'loading live data…', loading: true });
  const [lastUpdated, setLastUpdated] = useState(null);
  const [sampleTier, setSampleTier] = useState(SAMPLE_TIERS[0].label); // null once all tiers settle

  // Kept across renders so a manual refresh can reuse the same running
  // fetchers/signal as the initial load, instead of re-deriving them.
  const fetchersRef = useRef(null);
  const signalRef = useRef(null);

  useEffect(() => {
    const ctrl = new AbortController();
    const { signal } = ctrl;
    signalRef.current = signal;
    const patch = (p) => { setData((d) => ({ ...d, ...p })); setLastUpdated(new Date()); };
    const settle = (src) => setPending((s) => { const n = new Set(s); n.delete(src); return n; });
    const addPending = (src) => setPending((s) => new Set(s).add(src));
    // Aborted fetches come from effect cleanup (unmount / StrictMode), not real failures.
    const onFail = (src, msg, extra) => (e) => {
      if (signal.aborted) return;
      console.warn(msg, e);
      extra?.();
      settle(src);
    };

    const fetchers = {
      // Ads_Log/InMails live on this fetch.
      sheet: () => getJson(SHEET_URL, signal, { timeout: 60000 })
        .then((raw) => {
          const p = {};
          const ads = parseAds(raw); if (ads) p.ads = ads;
          const inmails = parseInmails(raw); if (inmails) p.inmails = inmails;
          patch(p);
          setStatus({ text: 'live · google sheets', loading: false });
          settle('sheet');
        })
        .catch(onFail('sheet', 'SHEET_URL fetch error', () => setStatus({ text: 'cached data (fetch failed)', loading: false }))),

      sales: () => getJson(TOTAL_SALES_URL, signal, { timeout: 60000 })
        .then((raw) => {
          const sales = parseSales(raw);
          if (sales) patch({ sales });
          settle('sales');
        })
        .catch(onFail('sales', 'TOTAL_SALES_URL fetch error')),

      // One fetch feeds Mails / CCBD / Pending Sales / Pending Delivery.
      legacy: () => getJson(LEGACY_URL, signal, { timeout: 60000 })
        .then((raw) => {
          const p = {};
          if (raw.Master_Log) {
            const ml = parseMasterLog(raw.Master_Log);
            Object.assign(p, { mlByDate: ml.byDate, mlByInd: ml.byInd, mlPrimary: ml.primary, mlFollowup: ml.followup, mlIndDate: ml.byIndDate });
          }
          if (raw.Pending_Sales) p.pendingSales = parsePendingSales(raw.Pending_Sales);
          if (raw.CCBD_BAU) p.ccbd = parseCcbd(raw.CCBD_BAU);
          if (raw.CCBD_Festive) p.ccbdFestive = parseCcbdFestive(raw.CCBD_Festive);
          p.pendingSamples = parsePendingSamples(raw.Pending_Delivery || []);
          patch(p);
          settle('legacy');
        })
        .catch(onFail('legacy', 'LEGACY_URL fetch error')),

      noor: () => getJson(NOOR_URL, signal)
        .then((raw) => { patch({ noorByDate: parseNoor(raw) }); settle('noor'); })
        .catch(onFail('noor', 'Noor Database fetch failed')),

      // ~70 tabs — give it more room than the smaller fetches above.
      ye: () => getJson(YE_URL, signal, { timeout: 90000 })
        .then((raw) => { patch({ yeByDate: parseNoor(raw) }); settle('ye'); })
        .catch(onFail('ye', 'YE Database fetch failed')),

      ny: () => getJson(NY_URL, signal)
        .then((raw) => { patch({ nyByDate: parseNoor(raw) }); settle('ny'); })
        .catch(onFail('ny', 'New Year Database fetch failed')),

      bd: () => getJson(BD_URL, signal)
        .then((raw) => {
          patch({ bd: parseBd(raw.Sheet1 || []), recurring: parseRecurring(raw['Recurring clients'] || []) });
          settle('bd');
        })
        .catch(onFail('bd', 'BD fetch failed')),

      diwali: () => getJson(DIWALI_URL, signal)
        .then((raw) => { patch({ diwali: parseDiwali(raw) }); settle('diwali'); })
        .catch(onFail('diwali', 'Diwali extras fetch failed')),
    };
    fetchersRef.current = { fetchers, addPending };

    SOURCES.forEach((src) => fetchers[src]());

    // Small-to-large sample tiers; each renders as soon as it lands.
    (async function loadTiers() {
      for (const tier of SAMPLE_TIERS) {
        if (signal.aborted) return;
        setSampleTier(tier.label);
        try {
          const raw = await getJson(SAMPLES_URL, signal, { params: tier.limit ? `&limit=${tier.limit}` : '' });
          const samples = parseSamples(raw);
          if (samples.length) patch({ samples });
        } catch (e) {
          if (signal.aborted) return;
          console.warn(`Samples tier "${tier.key}" failed`, e);
        }
      }
      setSampleTier(null);
    })();

    return () => ctrl.abort();
  }, []);

  // Re-runs the fetch for just the given sources, without touching anything
  // else — used by each tab's own refresh button and "refresh everything".
  const refreshSources = useCallback((names) => {
    const ref = fetchersRef.current;
    if (!ref || signalRef.current?.aborted) return;
    names.forEach((src) => {
      if (!ref.fetchers[src]) return;
      ref.addPending(src);
      ref.fetchers[src]();
    });
  }, []);

  // The sample tiers aren't in SOURCES/pending (their own small-to-large
  // loop runs once on mount) — refreshing them means restarting that loop.
  const refreshSamples = useCallback(() => {
    const signal = signalRef.current;
    if (!signal || signal.aborted) return;
    const patch = (p) => { setData((d) => ({ ...d, ...p })); setLastUpdated(new Date()); };
    (async () => {
      for (const tier of SAMPLE_TIERS) {
        if (signal.aborted) return;
        setSampleTier(tier.label);
        try {
          const raw = await getJson(SAMPLES_URL, signal, { params: tier.limit ? `&limit=${tier.limit}` : '' });
          const samples = parseSamples(raw);
          if (samples.length) patch({ samples });
        } catch (e) {
          if (signal.aborted) return;
          console.warn(`Samples tier "${tier.key}" failed`, e);
        }
      }
      setSampleTier(null);
    })();
  }, []);

  const refreshAll = useCallback(() => { refreshSources(SOURCES); refreshSamples(); }, [refreshSources, refreshSamples]);

  const isLoading = (bar) => (BAR_SOURCES[bar] || []).some((s) => pending.has(s));
  const ready = lastUpdated !== null;
  const anyLoading = pending.size > 0 || sampleTier !== null;

  return { data, status, lastUpdated, ready, isLoading, anyLoading, sampleTier, refreshSources, refreshSamples, refreshAll };
}
