// Tests for the powdery mildew risk index (Gubler-Thomas model on station temperatures).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreDay, powderyIndex, pmLevel, dayKey } from '../public/engine/mildew.js';

const OFF = 240; // Dubai, UTC+4
const day0 = Date.parse('2026-12-01T00:00:00+04:00');

/** Readings every 10 minutes for `days` local days. tempAt(dayIndex, hour) gives the temperature. */
function series(days, tempAt, untilHour = 24) {
  const out = [];
  for (let d = 0; d < days; d++) {
    for (let m = 0; m < 24 * 60; m += 10) {
      const hour = m / 60;
      if (d === days - 1 && hour >= untilHour) break;
      const temp = tempAt(d, hour);
      if (temp === undefined) continue; // station offline
      out.push({ at: day0 + d * 86400000 + m * 60000, temp });
    }
  }
  return out;
}
// Mildew weather: 18°C nights, 25°C from 9 AM to 7 PM (10 warm hours).
const mild = (d, h) => (h >= 9 && h < 19 ? 25 : 18);
const cold = () => 15;
const endOf = (days) => day0 + days * 86400000 - 60000;

test('a day counts with 6+ continuous hours at 21-29°C, not with 5', () => {
  const six = series(1, (d, h) => (h >= 10 && h < 16 ? 24 : 18));
  assert.equal(scoreDay(six).warm, true);
  const five = series(1, (d, h) => (h >= 10 && h < 15 ? 24 : 18));
  assert.equal(scoreDay(five).warm, false);
});

test('a short dip (45 min or less) does not break the run, a long one does', () => {
  const shortDip = series(1, (d, h) => (h >= 8 && h < 16 ? (h >= 11 && h < 11.5 ? 31 : 24) : 18));
  assert.equal(scoreDay(shortDip).warm, true);
  const longDip = series(1, (d, h) => (h >= 8 && h < 16 ? (h >= 11 && h < 12.5 ? 31 : 24) : 18));
  assert.equal(scoreDay(longDip).warm, false); // 3 h + 3.5 h, neither reaches 6
});

test('index starts at 60 after 3 warm days, then +20 a day up to 100', () => {
  const r = series(6, mild);
  const out = powderyIndex(r, { now: endOf(6), offsetMin: OFF });
  assert.deepEqual(out.days.map((d) => d.index), [20, 40, 60, 80, 100]);
  assert.equal(out.started, true);
  assert.equal(out.index, 100);
  assert.equal(out.level, 2);
  assert.equal(out.today.status, 'warm'); // the 6th day already had its warm hours
});

test('cool days take off 10 each once started, and reset the count before it starts', () => {
  const r = series(8, (d, h) => (d < 4 ? mild(d, h) : cold()));
  const out = powderyIndex(r, { now: endOf(8), offsetMin: OFF });
  assert.deepEqual(out.days.map((d) => d.index), [20, 40, 60, 80, 70, 60, 50]);
  assert.equal(out.level, 1);

  const early = series(5, (d, h) => (d === 2 ? cold() : mild(d, h)));
  const e = powderyIndex(early, { now: endOf(5), offsetMin: OFF });
  assert.deepEqual(e.days.map((d) => d.index), [20, 40, 0, 20]);
  assert.equal(e.started, false);
});

test('35°C heat for 15+ minutes takes off 10, even on a warm day', () => {
  const hot = (d, h) => (d < 4 ? mild(d, h) : h >= 9 && h < 19 ? 25 : h >= 13 && h < 13.5 ? 36 : 18);
  // Day 5: warm hours in the morning, a 36°C spike in the afternoon
  const r = series(6, (d, h) => (d === 4 ? (h >= 6 && h < 13 ? 25 : h >= 13 && h < 13.5 ? 36 : 18) : hot(d, h)));
  const out = powderyIndex(r, { now: endOf(6), offsetMin: OFF });
  const d5 = out.days[4];
  assert.equal(d5.hot, true);
  assert.equal(d5.change, 10); // +20 for warm hours, -10 for heat
});

test('a station outage holds the index instead of dropping it', () => {
  const r = series(6, (d, h) => (d === 4 ? (h < 3 ? 18 : undefined) : mild(d, h)));
  const out = powderyIndex(r, { now: endOf(6), offsetMin: OFF });
  const gap = out.days[4];
  assert.equal(gap.status, 'gap');
  assert.equal(gap.change, 0);
  assert.equal(out.days[3].index, gap.index);
});

test('a logged spray resets the index to 0', () => {
  const r = series(6, mild);
  const sprayDay = dayKey(day0 + 3 * 86400000, OFF);
  const out = powderyIndex(r, { now: endOf(6), offsetMin: OFF, sprays: [sprayDay] });
  assert.equal(out.days[3].index, 0);
  assert.equal(out.days[4].index, 20);
});

test('today waits until it has its warm hours', () => {
  const r = series(5, mild, 8); // last day only up to 8 AM: still cold
  const out = powderyIndex(r, { now: day0 + 4 * 86400000 + 8 * 3600000, offsetMin: OFF });
  assert.equal(out.today.status, 'pending');
  assert.equal(out.index, 80);
});

test('outlook uses the forecast shifted by the station bias', () => {
  const r = series(5, mild, 8);
  const now = day0 + 4 * 86400000 + 8 * 3600000;
  // Forecast: 20°C all day for the next 3 days. Alone that is too cool, with the station 2°C warmer it counts.
  const time = [], temp = [];
  for (let d = 4; d < 7; d++) for (let h = 0; h < 24; h++) {
    time.push(new Date(day0 + d * 86400000 + h * 3600000 + OFF * 60000).toISOString().slice(0, 13) + ':00');
    temp.push(20);
  }
  const forecast = { hourly: { time, temp }, utcOffset: OFF * 60 };
  const cool = powderyIndex(r, { now, offsetMin: OFF, forecast, tBias: 0 });
  assert.deepEqual(cool.outlook.map((o) => o.status), ['cool', 'cool', 'cool']);
  const warm = powderyIndex(r, { now, offsetMin: OFF, forecast, tBias: 2 });
  assert.deepEqual(warm.outlook.map((o) => o.status), ['warm', 'warm', 'warm']);
  assert.equal(warm.outlook.at(-1).index, 100);
});

test('levels follow UC IPM: 0-30 low, 40-50 medium, 60-100 high', () => {
  assert.equal(pmLevel(30), 0);
  assert.equal(pmLevel(40), 1);
  assert.equal(pmLevel(50), 1);
  assert.equal(pmLevel(60), 2);
});

test("real station data (Nov 23 - Dec 15): index starts Nov 26 and reaches high", async () => {
  const { readFileSync } = await import('node:fs');
  const rows = readFileSync(new URL('./fixtures/station-hourly.txt', import.meta.url), 'utf8').trim().split(',').map((s) => s.split(':').map(Number));
  // Hourly average temperatures from mom-plants-01, spread back out to one reading every 10 minutes.
  const r = rows.flatMap(([hr, t]) => [0, 10, 20, 30, 40, 50].map((m) => ({ at: (hr + 494289) * 3600000 + m * 60000, temp: t / 10 })));
  const out = powderyIndex(r, { now: Date.parse('2026-12-15T09:00:00+04:00'), offsetMin: OFF });
  assert.equal(out.days[0].status, 'gap'); // first evening: only 5 hours of readings
  assert.equal(out.days.find((d) => d.index === 60).day, '2026-11-26');
  assert.equal(out.index, 100);
  assert.equal(out.today.status, 'pending');
});
