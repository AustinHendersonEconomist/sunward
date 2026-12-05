/* "🎲 Pick a hike for me": four taps (how long, how hard, what you are
 * after, whether to forage), then ONE recommendation with a one-line reason,
 * drawn from the same forecast-and-wind ranking as a normal search. Loaded
 * after app.js and uses its globals (origin, readDriveMin, renderResults,
 * selectTrail, ...). The foraging answer adds the seasonal calendar from
 * forage.js; it never claims a plant is on a particular walk. */

"use strict";

(() => {
  const dlg = el("pick-dialog");
  const body = el("pick-body");
  if (!dlg || !body) return;

  const QUESTIONS = [
    { key: "len", q: "How long have you got?", opts: [
      ["short", "⏱ Under 1 h"], ["mid", "🕑 1–2 h"], ["long", "🌄 Half a day"]] },
    { key: "effort", q: "How hard?", opts: [
      ["gentle", "🚶 Gentle"], ["some", "⛰ Some climbing"], ["push", "🔥 Push me"]] },
    { key: "vibe", q: "What are you after?", opts: [
      ["views", "🏔 Views"], ["bush", "🌿 Bush"], ["beach", "🏖 Beach"],
      ["water", "💧 Water"], ["any", "🎲 Surprise me"]] },
    { key: "forage", q: "Want something to forage?", opts: [
      ["yes", "🫐 Yes, what's in season?"], ["no", "No thanks"]] },
  ];

  const LEN = { short: [null, 60], mid: [50, 130], long: [120, 330] };
  const EFFORT = {
    gentle: new Set(["easiest", "easy", null]),
    some: new Set(["easy", "moderate"]),
    push: new Set(["moderate", "hard", "expert"]),
  };
  const VIEW_RE = /\b(summit|peak|hill|hills|mount|mt|ridge|lookout|trig|spur|saddle|crater|rim|tor|bluffs?|head|headland|point|views?|viewpoint|knob|dome|range|tops|pass|skyline)\b/i;
  const WATER_RE = /\b(lakes?|river|stream|creek|falls|waterfall|cascades?|harbou?r|bay|estuary|lagoon|gorge|wetlands?|tarn|pond|springs?|inlet|beach|coast|coastal|cove|spit|wharf|sound|rapids|pools?|weir|reservoir)\b/i;
  // "Day walk", "Track", "Link path": real routes, but not something to name as a pick
  const BLAND_RE = /^(the )?((day|short|long|main|bush|nature|forest|walking|access|link|connector|loop|scenic|unnamed) )?(track|walk|walkway|path|trail|loop)$/i;
  const BEACH_RE = /\b(beach|coast|coastal|bay|spit|cove|sands?|dunes|estuary|shore|foreshore|esplanade|cliffs?|headland)\b/i;

  let step = 0;
  let answers = {};
  let picks = [];       // shortlist, best first
  let cursor = 0;
  let ctx = null;       // { opts, results, start, relaxed, season, climb, habitat }

  function count(path) {
    if (window.goatcounter && window.goatcounter.count) {
      window.goatcounter.count({ path, title: "Pick a hike", event: true });
    }
  }

  /* ---- questions ------------------------------------------------------- */

  function renderQuestion() {
    const Q = QUESTIONS[step];
    const dots = QUESTIONS.map((_, i) =>
      `<i class="${i < step ? "done" : i === step ? "on" : ""}"></i>`).join("");
    body.innerHTML = `
      <div class="pick-dots" aria-hidden="true">${dots}</div>
      <p class="pick-q">${escapeHtml(Q.q)}</p>
      <div class="pick-opts">${Q.opts.map(([v, label]) =>
        `<button type="button" class="pick-opt" data-v="${v}">${escapeHtml(label)}</button>`).join("")}</div>
      ${step > 0 ? `<button type="button" class="link-btn pick-back">← back</button>` : ""}`;
    for (const b of body.querySelectorAll(".pick-opt")) {
      b.addEventListener("click", () => {
        answers[Q.key] = b.dataset.v;
        step++;
        if (step < QUESTIONS.length) renderQuestion();
        else runPick();
      });
    }
    const back = body.querySelector(".pick-back");
    if (back) back.addEventListener("click", () => { step--; renderQuestion(); });
    const first = body.querySelector(".pick-opt");
    if (first) first.focus();
  }

  function open() {
    step = 0;
    answers = {};
    renderQuestion();
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
    count("pick-open");
  }

  function close() {
    if (typeof dlg.close === "function") dlg.close();
    else dlg.removeAttribute("open");
  }

  /* ---- when ------------------------------------------------------------- */

  /* Now, if there is a useful amount of daylight left today; first light if
   * it is not up yet; otherwise tomorrow morning. */
  function pickStart() {
    const today = Engine.nzDateStr();
    const mins = nowMinutesNZ();
    const day = daylightWindowNZ(today);
    if (day.first != null && mins < day.last - 90) {
      const m = Math.ceil(Math.max(mins, day.first) / 15) * 15;
      return { date: today, min: m,
        label: mins < day.first ? `from first light, ${minutesToHHMM(m)}` : `starting ${minutesToHHMM(m)} today` };
    }
    const date = Engine.nzDateStr(Engine.nzEpoch(today, "12:00") + 24 * 3600e3);
    const first = daylightWindowNZ(date).first;
    const m = Math.ceil(Math.max(first == null ? 540 : first + 60, 540) / 15) * 15;
    return { date, min: m, label: `tomorrow at ${minutesToHHMM(m)}` };
  }

  /* ---- the pick ---------------------------------------------------------- */

  function climbOf(trail) {
    let lo = Infinity, hi = -Infinity;
    for (const p of trail.points) {
      const e = p[2];
      if (e == null) continue;
      if (e < lo) lo = e;
      if (e > hi) hi = e;
    }
    return hi > lo ? hi - lo : 0;
  }

  function nearAny(starts, lon, lat, km) {
    const kx = Math.cos(lat * Math.PI / 180) * 111.32;
    for (const [x, y] of starts) {
      const dx = (x - lon) * kx, dy = (y - lat) * 110.57;
      if (dx * dx + dy * dy <= km * km) return true;
    }
    return false;
  }

  /* trail -> bool for one set of answers; `use` says which answers bind */
  function makeFilter(use, beachStarts, climb, habitat) {
    return (trail) => {
      if (!trail.name || trail.category === "osm:track" || BLAND_RE.test(trail.name.trim())) return false;
      const cat = trail.category || "";
      const kind = cat.startsWith("place:") ? cat.slice(6) : "hike";
      const vibe = use.vibe ? answers.vibe : "any";
      const nearBeach = nearAny(beachStarts, trail.start[0], trail.start[1], 0.8);
      if (kind !== "hike" && !(vibe === "beach" && kind === "beach")) return false;
      if (kind === "hike") {
        if (use.len) {
          const [lo, hi] = LEN[answers.len];
          const est = trail.est_minutes;
          if (est == null || (lo != null && est < lo) || (hi != null && est > hi)) return false;
        }
        if (use.effort && !EFFORT[answers.effort].has(trail.difficulty || null)) return false;
      }
      const c = climbOf(trail);
      const canopyOk = (trail.canopy_type === "native" || trail.canopy_type === "mixed")
        && (trail.canopy_frac || 0) >= 0.3;
      if (vibe === "views" && !(VIEW_RE.test(trail.name) || c >= 120)) return false;
      if (vibe === "bush" && !canopyOk) return false;
      if (vibe === "beach" && !(kind === "beach" || nearBeach || BEACH_RE.test(trail.name))) return false;
      if (vibe === "water" && !(WATER_RE.test(trail.name) || nearBeach)) return false;
      climb.set(trail.id, c);
      const hab = new Set();
      if ((trail.canopy_frac || 0) < 0.7) hab.add("open");
      if ((trail.canopy_frac || 0) >= 0.3) hab.add("bush");
      if (WATER_RE.test(trail.name)) hab.add("water");
      if (kind === "beach" || nearBeach) hab.add("coast");
      habitat.set(trail.id, hab);
      return true;
    };
  }

  /* edible plants for a result that are in season on the pick's date:
   * reported on the track, and model suggestions >= 30% */
  function forageFinds(r) {
    const out = { reported: [], model: [], toxic: [] };
    if (!ctx || !ctx.fx || !r.start) return out;
    const { ix, recs } = ctx.fx;
    const rec = recs.get(r.id) || { r: [], m: [] };
    const zone = Forage.zoneOf(r.start[1], r.start[0]);
    for (const row of rec.r) {
      const t = ix.byKey.get(row[0]);
      if (!t) continue;
      if (t.role === "toxic") { out.toxic.push({ t, row }); continue; }
      if (Forage.season(t, ctx.month, zone).now === "in") out.reported.push({ t, row });
    }
    for (const row of rec.m) {
      const t = ix.byKey.get(row[0]);
      if (t && row[1] >= 30 && Forage.season(t, ctx.month, zone).now === "in") out.model.push({ t, row });
    }
    return out;
  }

  function pickScore(r) {
    let s = r.sun.score != null ? r.sun.score : r.sun.effective;
    const c = ctx.climb.get(r.id) || 0;
    if (answers.effort === "gentle" && c < 80) s += 0.04;
    if (answers.effort === "push") s += Math.min(0.08, c / 4000);
    if (answers.vibe === "bush") s += 0.1 * (r.canopy_frac || 0);
    if (answers.vibe === "views") s += Math.min(0.08, c / 2500);
    if (r.source === "doc" || r.source === "hnk") s += 0.03;   // curated, described
    if (answers.forage === "yes" && ctx.fx) {
      const f = forageFinds(r);
      s += Math.min(0.16, 0.08 * f.reported.length) + Math.min(0.04, 0.02 * f.model.length);
    }
    return s - 0.0015 * (r.drive_min_est || 0);
  }

  async function runPick() {
    body.innerHTML = `<p class="pick-q">Looking at the sky…</p>
      <p class="pick-small">Checking terrain shadow, cloud and wind for every walk in range.</p>`;
    try {
      await Engine.ensureCells([origin.lon, origin.lat], readDriveMin() * DRIVE_KM_PER_MIN);
      const start = pickStart();
      const startMs = Engine.nzEpoch(start.date, minutesToHHMM(start.min));
      const base = { lat: origin.lat, lon: origin.lon, driveMin: readDriveMin(), startMs };
      const beachStarts = Engine.candidatesInRange({ ...base, kinds: ["beach"] })
        .map((r) => r.start);
      const month = Number(start.date.slice(5, 7));

      // strict first; then let go of the answers least likely to matter
      const tries = [
        { use: { len: true, effort: true, vibe: true }, relaxed: null },
        { use: { len: true, effort: false, vibe: true }, relaxed: "how hard" },
        { use: { len: true, effort: true, vibe: false }, relaxed: "what you're after" },
        { use: { len: false, effort: false, vibe: false }, relaxed: "everything but distance" },
      ];
      let results = [];
      let relaxed = null;
      const climb = new Map();
      const habitat = new Map();
      for (const t of tries) {
        const filter = makeFilter(t.use, beachStarts, climb, habitat);
        results = await Engine.search({ ...base, filter, limit: 40,
          useWeather: true, rankBy: "forecast", mode: sunMode });
        if (results.length) { relaxed = t.relaxed; break; }
      }
      ctx = { opts: { ...base }, results, start, relaxed, climb, habitat, month, fx: null };
      if (answers.forage === "yes" && results.length) {
        const [ix, recs, reg] = await Promise.all([Forage.loadIndex(),
          Forage.forTrails(results), Forage.regional(origin.lat, origin.lon, month)]);
        if (ix) ctx.fx = { ix, recs, reg };
      }
      if (!results.length) {
        body.innerHTML = `<p class="pick-q">Nothing named within a ${readDriveMin()}-minute drive.</p>
          <p class="pick-small">Try a longer drive time on the main form, then ask again.</p>
          <div class="pick-actions"><button type="button" class="pick-primary" id="pick-restart">Start over</button></div>`;
        el("pick-restart").addEventListener("click", () => { step = 0; renderQuestion(); });
        return;
      }
      const scored = results.map((r) => ({ r, s: pickScore(r) }))
        .sort((a, b) => b.s - a.s);
      const best = scored[0].s;
      picks = scored.filter((x, i) => i < 8 && x.s >= best - 0.2).map((x) => x.r);
      if (answers.vibe === "any") {
        for (let i = picks.length - 1; i > 0; i--) {   // surprise = shuffled
          const j = Math.floor(Math.random() * (i + 1));
          [picks[i], picks[j]] = [picks[j], picks[i]];
        }
      }
      labelResults(picks);
      cursor = 0;
      renderPick();
      count("pick-result");
    } catch (err) {
      body.innerHTML = `<p class="pick-q">Something went wrong: ${escapeHtml(err.message)}</p>`;
    }
  }

  /* ---- the answer -------------------------------------------------------- */

  function whyLine(r) {
    const parts = [];
    const pct = Math.round(100 * (sunMode === "shade" ? r.sun.shade : r.sun.effective));
    if (sunMode === "shade") parts.push(`${pct}% in shade`);
    else if (pct >= 90) parts.push("sun nearly the whole way");
    else parts.push(`${pct}% of the walk in sun`);
    if (sunMode !== "shade" && !r.sun.no_forecast && r.sun.cloud_cover >= 0.5) {
      parts[0] += " despite the cloud about";
    }
    const w = r.wx;
    if (w && w.wind_kmh >= 20 && w.exposure < 0.35) {
      parts.push(`sheltered from the ${Engine.windName(w.wind_from)}`);
    }
    const c = ctx.climb.get(r.id) || 0;
    if (answers.vibe === "bush" && r.canopy_frac) {
      parts.push(`${Math.round(r.canopy_frac * 100)}% under bush`);
    } else if (answers.vibe === "views" && c >= 60) {
      parts.push(`climbs about ${Math.round(c / 10) * 10} m for the view`);
    } else if (answers.vibe === "beach") {
      parts.push("right by the sea");
    } else if (answers.vibe === "water") {
      parts.push("by the water");
    } else if (answers.effort === "push" && c >= 150) {
      parts.push(`${Math.round(c / 10) * 10} m of up`);
    }
    if (answers.forage === "yes") {
      const f = forageFinds(r);
      if (f.reported.length) {
        const names = f.reported.slice(0, 2).map((x) => x.t.name.split(" (")[0].toLowerCase());
        parts.push(`${names.join(" and ")} reported on the track and in season`);
      }
    }
    parts.push(`~${Math.max(1, Math.round(r.drive_min_est))} min drive`);
    const s = parts.join(", ");
    return s.charAt(0).toUpperCase() + s.slice(1) + ".";
  }

  function forageHtml(r) {
    if (answers.forage !== "yes") return "";
    if (!ctx.fx) {
      return `<div class="forage"><p class="forage-fine">Foraging data didn't load. Try again in a moment.</p></div>`;
    }
    const f = forageFinds(r);
    const li = ({ t, row }, extra) => `<li><b>${escapeHtml(t.name)}</b>${extra}: ${escapeHtml(t.tip)}</li>`;
    let html = "";
    if (f.toxic.length) {
      html += `<p class="forage-warn">⚠ Poisonous plants reported on this track: ${f.toxic.map((x) =>
        `<b>${escapeHtml(x.t.name)}</b>`).join(", ")}. ${escapeHtml(f.toxic[0].t.tip)}</p>`;
    }
    if (f.reported.length) {
      html += `<div class="forage-title">🌿 Reported on this track, in season now</div>
        <ul>${f.reported.slice(0, 5).map((x) => li(x,
          ` <small>(${x.row[1]} sighting${x.row[1] === 1 ? "" : "s"}${x.row[2] ? `, latest ${Forage.monthLabel(x.row[2])}` : ""},
           <a href="${Forage.inatUrl(x.row[4])}" target="_blank" rel="noopener">photo ↗</a>)</small>`)).join("")}</ul>`;
    }
    if (f.model.length) {
      html += `<div class="forage-title">🔎 Worth looking for (model)</div>
        <ul>${f.model.slice(0, 3).map((x) => li(x,
          ` <small>(${Forage.chanceWord(x.row[1])}, ${x.row[1]}%; ${x.row[2]} sightings within 2 km)</small>`)).join("")}</ul>`;
    }
    const reg = ctx.fx.reg;
    if (!f.reported.length && !f.model.length && reg && reg.items.length) {
      html += `<div class="forage-title">🌿 Nothing reported on this track yet. In season around ${escapeHtml(reg.region)} in ${Forage.monthName(ctx.month)}:</div>
        <p class="pick-small">${reg.items.map((x) => escapeHtml(x.t.name)).join(", ")}</p>`;
    }
    const berries = [...f.reported, ...f.model].some((x) => /berr|fruit/i.test(
      x.t.harvests.map((h) => h.part).join(" ")));
    if (berries && !f.toxic.some((x) => x.t.key === "tutu")) {
      html += `<p class="forage-warn">⚠ Tutu fruits at the same time: drooping strings of juicy, black-purple berries on a shrub with glossy leaves in opposite pairs. It is highly poisonous. Never eat a berry you can't name for certain.</p>`;
    }
    const m = ctx.fx.ix.model;
    html += `<p class="forage-fine">"Reported" means an iNaturalist sighting within about 50 m of the track: a strong lead, not a promise.
      ${m ? `Model chances were checked against later sightings on ${m.surveyed_trails} tracks.` : ""}
      Only eat what you can identify with certainty. Picking isn't allowed in national parks or most reserves.</p>`;
    return `<div class="forage">${html}</div>`;
  }

  function renderPick() {
    const r = picks[cursor];
    const relaxedNote = ctx.relaxed
      ? `<p class="pick-small">Nothing matched every answer, so I let go of ${escapeHtml(ctx.relaxed)}.</p>` : "";
    const meta = [];
    if (r.difficulty) meta.push(`<span class="chip ${escapeHtml(r.difficulty)}">${escapeHtml(r.difficulty)}</span>`);
    meta.push(`<span>🥾 ${fmtMinutes(r.est_minutes)}</span>`);
    meta.push(`<span>🚗 ~${Math.round(r.drive_min_est)} min</span>`);
    const wind = windChip(r);
    if (wind) meta.push(wind);
    body.innerHTML = `
      <p class="pick-small">For ${escapeHtml(ctx.start.label)} · pick ${cursor + 1} of ${picks.length}</p>
      <div class="pick-result">
        <h3 class="pick-name">${escapeHtml(displayName(r))}</h3>
        <p class="pick-why">${escapeHtml(whyLine(r))}</p>
        <div class="meta">${meta.join("")}</div>
      </div>
      ${relaxedNote}
      ${forageHtml(r)}
      <div class="pick-actions">
        <button type="button" class="pick-primary" id="pick-show">Show me</button>
        <button type="button" class="pick-secondary" id="pick-again"
          ${picks.length < 2 ? "disabled" : ""}>Try another</button>
        <button type="button" class="link-btn" id="pick-restart">Start over</button>
      </div>`;
    el("pick-show").addEventListener("click", showPick);
    el("pick-again").addEventListener("click", () => {
      cursor = (cursor + 1) % picks.length;
      renderPick();
    });
    el("pick-restart").addEventListener("click", () => { step = 0; answers = {}; renderQuestion(); });
    el("pick-show").focus();
  }

  /* Put the pick on the main page: its date and time on the form, the
   * shortlist as the result list, and the pick selected on the map. */
  function showPick() {
    const r = picks[cursor];
    close();
    count("pick-show");
    dateInput.value = ctx.start.date;
    timeInput.value = minutesToHHMM(ctx.start.min);
    syncScrubRange();
    lastSearchOpts = ctx.opts;
    lastResults = picks.slice();
    lastSearchBounds = map.getBounds();
    renderResults(lastResults);
    const card = lastCardById.get(r.id) || null;
    selectTrail(r, card);
    if (card) card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    showStatus(`🎲 Your pick is highlighted, with ${picks.length - 1} other`
      + ` good match${picks.length === 2 ? "" : "es"} below.`);
  }

  el("pick-btn").addEventListener("click", open);
  el("pick-close").addEventListener("click", close);
  // a click on the backdrop (outside the dialog box) closes it
  dlg.addEventListener("click", (ev) => { if (ev.target === dlg) close(); });
})();
