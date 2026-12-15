// Powdery mildew risk index from the Field Station's own temperatures.
//
// MODEL: the Gubler-Thomas powdery mildew risk index (UC Davis), the conidial stage, as published by UC IPM:
//   https://ipm.ucanr.edu/DISEASE/DATABASE/grapepowderymildew.html
// - A day "counts" when it has 6+ continuous hours between 70 and 85°F (21.1-29.4°C).
//   Short dips outside that band (45 minutes or less) don't break the run.
// - The index starts after 3 counting days in a row (20 points each, so it starts at 60).
// - After that: +20 for a counting day, -10 for a day that doesn't count,
//   -10 if it reaches 95°F (35°C) for 15+ minutes. It never rises more than 20 or falls more than 10 in a day.
// - Kept between 0 and 100. 0-30 low, 40-50 medium, 60-100 high. Spraying resets it to 0.
//
// Why this disease for Dubai: powdery mildew is the fungus of warm, dry places. Unlike blights and downy
// mildew it does not need wet leaves, so a leaf-wetness rule says "low" all winter in Dubai while
// powdery mildew can spread. This model only needs temperature, which the station measures well.
//
// Local tuning (FarmerMate's own changes, not part of the published model):
// - It runs on the station's measured temperature next to the plant, not a city forecast.
// - The station sometimes loses power or WiFi. A day with less than 18 hours of readings and no
//   counting run is a "gap": the index holds instead of dropping, so an outage doesn't fake a low risk.
// - The outlook for the next days uses the forecast, shifted by how much warmer or cooler the station
//   has been than the forecast over the last week.
// Built for grapes. On other plants it is a guide to "mildew weather", not a promise.

export const PM = {
  lo: 21.1, // 70°F
  hi: 29.4, // 85°F
  hot: 35, // 95°F
  needMin: 360, // 6 continuous hours
  breakMin: 45, // a dip longer than this breaks the run
  hotMin: 15,
  minHours: 18, // fewer hours of data than this, with no counting run, is a gap
};

export const pmLevel = (index) => (index >= 60 ? 2 : index >= 40 ? 1 : 0);

/** Local calendar day 'YYYY-MM-DD' for a timestamp. */
export const dayKey = (at, offsetMin) => new Date(at + offsetMin * 60000).toISOString().slice(0, 10);

/**
 * Score one day's temperatures.
 * pts: [{at, temp}] sorted, all in the same local day. stepMin: how often a point is taken.
 * @returns {{ runMin, hot, hours, warm }}
 */
export function scoreDay(pts, stepMin = 10) {
  const maxGap = (stepMin + PM.breakMin) * 60000;
  let runMin = 0;
  let start = null;
  let lastIn = null;
  let hotStart = null;
  let hot = false;
  const hours = new Set();
  let prev = null;
  for (const p of pts) {
    if (p.temp == null) { prev = null; continue; }
    hours.add(Math.floor(p.at / 3600000));
    const inBand = p.temp >= PM.lo && p.temp <= PM.hi;
    if (inBand) {
      if (lastIn == null || p.at - lastIn > maxGap) start = p.at;
      lastIn = p.at;
      runMin = Math.max(runMin, (lastIn - start) / 60000 + stepMin);
    }
    // Hot: consecutive points at 35°C+ covering at least 15 minutes.
    if (p.temp >= PM.hot) {
      if (hotStart == null || !prev || p.at - prev.at > stepMin * 1.5 * 60000) hotStart = p.at;
      if ((p.at - hotStart) / 60000 + stepMin >= PM.hotMin) hot = true;
    } else hotStart = null;
    prev = p;
  }
  return { runMin: Math.round(runMin), hot, hours: hours.size, warm: runMin >= PM.needMin };
}

/** Group points into local days. */
function byDay(points, offsetMin) {
  const days = new Map();
  for (const p of points) {
    const k = dayKey(p.at, offsetMin);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(p);
  }
  return days;
}

const nextDay = (k, n = 1) => new Date(Date.parse(`${k}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** One step of the index. status: 'warm' | 'cool' | 'gap' | 'spray'. */
function step(s, status, hot) {
  const before = s.index;
  if (status === 'spray') {
    s.index = 0;
  } else if (status === 'gap') {
    /* hold */
  } else if (!s.started) {
    if (status === 'warm') {
      s.trigger += 1;
      s.index = Math.min(60, s.trigger * 20);
      if (s.trigger >= 3) s.started = true;
    } else {
      s.trigger = 0;
      s.index = 0;
    }
  } else {
    let change = status === 'warm' ? 20 : -10;
    if (hot) change -= 10;
    change = Math.max(-10, Math.min(20, change));
    s.index = Math.max(0, Math.min(100, s.index + change));
  }
  return s.index - before;
}

/**
 * Run the index over the station's readings.
 * @param readings [{at, temp}] oldest first
 * @param opts { now, offsetMin, sprays: ['YYYY-MM-DD'], forecast: { hourly:{time,temp}, utcOffset }, tBias }
 * @returns {{ index, level, started, trigger, days, today, outlook }}
 */
export function powderyIndex(readings, opts = {}) {
  const now = opts.now ?? Date.now();
  const offsetMin = opts.offsetMin ?? 240;
  const sprays = new Set(opts.sprays || []);
  const pts = readings.filter((r) => r.at <= now).map((r) => ({ at: r.at, temp: r.temp }));
  const todayKey = dayKey(now, offsetMin);
  const s = { index: 0, started: false, trigger: 0 };
  const days = [];
  let today = null;

  if (pts.length) {
    const grouped = byDay(pts, offsetMin);
    for (let k = dayKey(pts[0].at, offsetMin); k <= todayKey; k = nextDay(k)) {
      const sc = scoreDay(grouped.get(k) || []);
      if (k === todayKey) {
        today = { day: k, ...sc };
        // Today only counts once it has its 6 warm hours (or a spray was logged).
        if (sprays.has(k)) today.status = 'spray';
        else today.status = sc.warm ? 'warm' : 'pending';
        if (today.status !== 'pending') today.change = step(s, today.status, sc.hot);
        today.index = s.index;
        break;
      }
      let status = sc.warm ? 'warm' : sc.hours < PM.minHours ? 'gap' : 'cool';
      if (sprays.has(k)) status = 'spray';
      const change = step(s, status, sc.hot);
      days.push({ day: k, status, change, index: s.index, runMin: sc.runMin, hours: sc.hours, hot: sc.hot });
    }
  }

  const outlook = forecastOutlook(s, today, pts, opts, offsetMin, todayKey, now);
  return { index: s.index, level: pmLevel(s.index), started: s.started, trigger: s.trigger, days, today, outlook };
}

/** Carry the index forward with the forecast, shifted by the station's measured temperature bias. */
function forecastOutlook(state, today, pts, opts, offsetMin, todayKey, now) {
  const f = opts.forecast;
  if (!f?.hourly?.time?.length) return [];
  const bias = opts.tBias ?? 0;
  const fOffset = (f.utcOffset ?? offsetMin * 60) * 1000;
  // Open-Meteo times are local wall-clock times, so turn them back into real timestamps.
  const fpts = f.hourly.time
    .map((t, i) => ({ at: Date.parse(`${t}:00Z`) - fOffset, temp: f.hourly.temp[i] == null ? null : f.hourly.temp[i] + bias }))
    .filter((p) => p.at > now && p.temp != null);
  const grouped = byDay(fpts, offsetMin);
  const s = { ...state };
  const out = [];
  // Finish today: what was measured so far plus the forecast for the rest of the day.
  if (today?.status === 'pending') {
    const measured = pts.filter((p) => dayKey(p.at, offsetMin) === todayKey);
    const rest = (grouped.get(todayKey) || []).flatMap((p) => [0, 10, 20, 30, 40, 50].map((m) => ({ at: p.at + m * 60000, temp: p.temp })));
    const sc = scoreDay([...measured, ...rest].sort((a, b) => a.at - b.at));
    const status = sc.warm ? 'warm' : 'cool';
    step(s, status, sc.hot);
    out.push({ day: todayKey, status, index: s.index, level: pmLevel(s.index), runMin: sc.runMin, partial: true });
  }
  for (let k = nextDay(todayKey), n = 0; n < 2; k = nextDay(k), n++) {
    const hrs = grouped.get(k) || [];
    if (hrs.length < 20) break; // the forecast doesn't cover the whole day
    const sc = scoreDay(hrs, 60);
    const status = sc.warm ? 'warm' : 'cool';
    step(s, status, sc.hot);
    out.push({ day: k, status, index: s.index, level: pmLevel(s.index), runMin: sc.runMin });
  }
  return out;
}
