/* Sunward foraging layer (data from tools/export_forage.py).
 *
 * Two tiers, never blended:
 *   REPORTED — openly licensed, research-grade iNaturalist sightings on or
 *              within ~50-100 m of the track line. Evidence the plant grew
 *              there when photographed, quoted with counts, dates and links.
 *   MODEL    — for plants not yet reported on a track: the local share of
 *              sightings within 2 km times a habitat lift, calibrated on a
 *              time holdout into "x% of similar tracks later had it reported".
 * Seasons come from iNat "fruits"/"flowers" annotations per month and zone
 * (north = North Island + Nelson/Marlborough), else a fixed calendar.
 * Poisonous plants are never suggested and always flagged when reported.
 *
 * Loaded lazily: data/forage/index.json once, then one small file per
 * 1-degree cell, only when a walk is opened or the picker asks. */

"use strict";

const Forage = (() => {
  const BASE = "data/forage/";
  let indexPromise = null;
  const cellPromises = new Map();

  function loadIndex() {
    if (!indexPromise) {
      indexPromise = fetch(BASE + "index.json")
        .then((r) => (r.ok ? r.json() : null))
        .then((ix) => {
          if (!ix) return null;
          ix.byKey = new Map(ix.taxa.map((t) => [t.key, t]));
          ix.cellSet = new Set(ix.cells);
          return ix;
        })
        .catch(() => null);
    }
    return indexPromise;
  }

  /* same keying as export_static.cell_for: floor of the start point */
  function cellIdFor(lon, lat) {
    return `${Math.floor(lon)}_${Math.floor(lat)}`;
  }

  async function loadCell(cellId) {
    const ix = await loadIndex();
    if (!ix || !ix.cellSet.has(cellId)) return {};
    if (!cellPromises.has(cellId)) {
      cellPromises.set(cellId, fetch(`${BASE}${cellId}.json`)
        .then((r) => (r.ok ? r.json() : {})).catch(() => ({})));
    }
    return cellPromises.get(cellId);
  }

  /* forage record for one trail: { r: [...], m: [...] } (empty if none) */
  async function forTrail(trailId, startLonLat) {
    if (!startLonLat) return { r: [], m: [] };
    const cell = await loadCell(cellIdFor(startLonLat[0], startLonLat[1]));
    return cell[String(trailId)] || { r: [], m: [] };
  }

  /* records for many trails at once (the picker): Map id -> record */
  async function forTrails(results) {
    const ids = new Set(results.filter((r) => r.start)
      .map((r) => cellIdFor(r.start[0], r.start[1])));
    const cells = await Promise.all([...ids].map(loadCell));
    const merged = Object.assign({}, ...cells);
    return new Map(results.map((r) => [r.id, merged[String(r.id)] || { r: [], m: [] }]));
  }

  function isNorthIsland(lat, lon) {
    return lat > -40.4 || (lon > 174.6 && lat > -41.7);
  }
  function zoneOf(lat, lon) {
    return (isNorthIsland(lat, lon) || (lat > -42.0 && lon > 172.3)) ? "north" : "south";
  }
  function regionName(lat, lon) {
    if (isNorthIsland(lat, lon)) {
      if (lat > -36.4) return "Northland";
      if (lat > -37.3) return "Auckland";
      if (lat > -39.0) return lon > 176.9 ? "the eastern Bay of Plenty" : "Waikato and the Bay of Plenty";
      return lon > 176.0 ? "Hawke's Bay and the east" : "the lower North Island";
    }
    if (lat > -42.0 && lon > 172.3) return "Nelson and Marlborough";
    if ((lat > -42.0 && lon <= 172.3) || (lat > -44.0 && lon < 171.3)) return "the West Coast";
    if (lat > -44.9) return "Canterbury";
    if (lat > -46.0 && lon > 168.5) return "Otago";
    return "Southland";
  }

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep",
    "Oct", "Nov", "Dec"];
  const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];
  const IN_SEASON = 0.5;   // month weight vs the peak month
  const EDGE_SEASON = 0.2;

  /* "Dec–Mar" from 12 weights (wrapping across the new year) */
  function monthRange(weights, cut = EDGE_SEASON) {
    const on = weights.map((w) => w >= cut);
    if (on.every(Boolean)) return "all year";
    if (!on.some(Boolean)) return "";
    const runs = [];
    let start = on.findIndex((x) => !x);          // begin just after an "off" month
    for (let k = 1; k <= 12; k++) {
      const m = (start + k) % 12;
      if (on[m] && !on[(m + 11) % 12]) runs.push([m, m]);
      if (on[m] && runs.length) runs[runs.length - 1][1] = m;
    }
    return runs.map(([a, b]) => (a === b ? MONTHS[a] : `${MONTHS[a]}–${MONTHS[b]}`)).join(", ");
  }

  /* season status of one plant in month (1-12) and zone:
   * { now: "in"|"edge"|"out", parts: [{part, now, range, source}] } — "now" is
   * the best of its harvests (leaves all year beat berries out of season). */
  function season(taxon, month, zone) {
    const rank = { in: 2, edge: 1, out: 0 };
    let best = "out";
    const parts = taxon.harvests.map((h) => {
      const w = h[zone][month - 1];
      const now = w >= IN_SEASON ? "in" : w >= EDGE_SEASON ? "edge" : "out";
      if (rank[now] > rank[best]) best = now;
      return { part: h.part, now, range: monthRange(h[zone]), source: h.source };
    });
    return { now: best, parts };
  }

  /* edible plants in season around (lat, lon) this month, by the data —
   * the regional list shown when a walk has nothing reported */
  async function regional(lat, lon, month) {
    const ix = await loadIndex();
    if (!ix) return null;
    const zone = zoneOf(lat, lon);
    const items = ix.taxa.filter((t) => t.role === "edible")
      .map((t) => ({ t, s: season(t, month, zone) }))
      .filter((x) => x.s.now === "in");
    return { region: regionName(lat, lon), month, items };
  }

  function inatUrl(obsId) {
    return `https://www.inaturalist.org/observations/${obsId}`;
  }
  function monthLabel(ym) {
    if (!ym || ym.length < 7) return "";
    return `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
  }
  function chanceWord(pct) {
    return pct >= 40 ? "likely" : pct >= 15 ? "possible" : "outside chance";
  }

  return {
    loadIndex, forTrail, forTrails, season, regional, zoneOf, regionName,
    monthRange, inatUrl, monthLabel, chanceWord,
    monthName: (m) => MONTHS_LONG[m - 1],
  };
})();
