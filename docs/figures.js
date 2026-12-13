// All inputs are local. `hard20` is built from the measurements by study/publish.py.
(() => {
  "use strict";
  const { panels, titles, methods, rows } = hard20;
  const byId = (id) => document.getElementById(id);
  const set = (id, html) => {
    byId(id).innerHTML = html;
  };
  const names = {
    raw: "Full history¹",
    shake: "Pruning + Pi",
    hybrid: "Hybrid",
    carry: "Carry prototype",
    self: "Editing + Pi",
    meter: "Meter + Pi",
    pi: "Pi summary",
    snap: "Snapcompact",
    installed: "Modified pi-blackhole (variant A)",
    candidate: "Modified pi-blackhole (variant B)",
    upstream: "pi-blackhole",
    memory: "Variant B + memory",
    recent: "Recent only",
  };
  const actors = { combined: "Both models", astra: "Astra", terra: "Terra" };
  const short = {
    ...names,
    raw: "Full history",
    shake: "Pruning",
    installed: "Variant A",
    candidate: "Variant B",
    memory: "B + memory",
    carry: "Prototype",
  };
  const palette = {
    raw: "#506460",
    shake: "#066356",
    hybrid: "#674794",
    pi: "#aa4225",
    carry: "#205d9e",
    self: "#205d9e",
    meter: "#205d9e",
    snap: "#8f5a21",
    recent: "#506460",
  };
  const color = (id) => palette[id] || "#76534c";
  const ids = Object.keys(names);
  const pct = (fraction) => `${+(100 * fraction).toFixed(1)}%`;
  const usd = (n) => (n == null ? "—" : "$" + n.toFixed(3));
  const sec = (n) => (n == null ? "—" : Math.round(n) + "s");
  function bindSwitch(id, change) {
    const group = byId(id);
    group.addEventListener("click", (event) => {
      const target = event.target.closest("button[data-id]");
      if (!target) return;
      for (const b of group.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === target));
      change(target.dataset.id);
    });
  }
  function options(id, values, selected) {
    const el = byId(id);
    for (const [key, label] of Object.entries(values)) el.add(new Option(label, key));
    el.value = selected;
  }
  let pool = "combined",
    perPass = false;
  const axes = byId("axes"),
    focus = byId("focus"),
    sort = byId("sort");
  options("focus", names, "hybrid");
  function measurements() {
    return ids.map((id) => {
      const m = panels[pool][id];
      return { id, ...m, usd: perPass ? m.usd_per_pass : m.usd, sec: perPass ? m.sec_per_pass : m.sec };
    });
  }
  function bar(n, max, label) {
    return `<span class="bar"><i style="--size:${pct((n ?? 0) / max)}" aria-hidden="true"></i><b>${label}</b></span>`;
  }
  function scorecard() {
    const list = measurements(),
      per = perPass ? "pass" : "attempt";
    const highCost = Math.max(...list.map((m) => m.usd)),
      highSec = Math.max(...list.map((m) => m.sec));
    const key = sort.value;
    if (key === "score") list.sort((a, b) => b.wins - a.wins || a.usd - b.usd);
    else list.sort((a, b) => (a[key] ?? Infinity) - (b[key] ?? Infinity));
    const n = list[0].n;
    byId("score-context").textContent =
      pool === "combined"
        ? "40 runs per policy: 20 with GPT-6.3 Astra at xhigh effort and 20 with GPT-6.1 Terra at medium. The same 20 projects, not 40 independent problems."
        : `20 projects per policy on ${pool === "astra" ? "GPT-6.3 Astra at xhigh" : "GPT-6.1 Terra at medium"} effort. One run per project and policy.`;
    const table = list
      .map(
        ({
          id,
          wins,
          usd: cost,
          sec: time,
        }) => `<tr class="${id === "raw" ? "refrow" : id === "shake" || id === "hybrid" ? "lead" : ""}" style="--tone:${color(id)}">
      <th scope="row"><a href="#${id}">${names[id]}</a></th><td>${bar(wins, n, `${wins}/${n}`)}</td><td>${bar(cost, highCost, usd(cost))}</td><td>${bar(time, highSec, sec(time))}</td></tr>`,
      )
      .join("");
    set(
      "scores",
      `<table class="bars" aria-label="${actors[pool]}, number of passes and resources per ${per}"><thead><tr><th>Context policy</th><th>Passes</th><th>USD</th><th>Time</th></tr></thead><tbody>${table}</tbody></table>`,
    );
    set(
      "denominator",
      perPass
        ? "Per pass divides cost and time of <em>all</em> attempts by passes, including spending on failures. A dash means no passes. It is not the mean of successful runs alone."
        : "Per attempt includes failures. Bar lengths are relative to the longest bar in each resource column. Passes use the full number of runs. Select a policy name for its explanation.",
    );
    drawPlot();
  }
  // The scorecard is the accessible data table. The chart and selector are linked alternatives.
  function drawPlot() {
    const list = measurements(),
      selected = list.find((m) => m.id === focus.value);
    const axis = axes.value,
      time = axis === "time",
      resources = axis === "both";
    const xKey = time ? "sec" : "usd",
      yKey = resources ? "sec" : "success";
    const data = list.filter((m) => m[xKey] != null && m[yKey] != null);
    const node = byId("plot");
    const width = Math.max(270, Math.round(node.getBoundingClientRect().width)),
      narrow = width < 480;
    const w = width,
      h = narrow ? 335 : 375,
      L = narrow ? 49 : 60,
      R = w - (narrow ? 18 : 28),
      T = 39,
      B = h - 55;
    const unit = perPass ? "pass" : "attempt";
    function step(key) {
      if (key === "success") return 0.25;
      const high = Math.max(...data.map((m) => m[key]));
      const rough = high / (narrow ? 3 : 5),
        power = 10 ** Math.floor(Math.log10(rough));
      return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((v) => v * power >= rough) * power;
    }
    function scale(key, from, to) {
      const gap = step(key),
        count = key === "success" ? 4 : Math.ceil(Math.max(...data.map((m) => m[key])) / gap);
      const at = (value) => from + ((to - from) * value) / (count * gap);
      const ticks = Array.from({ length: count + 1 }, (_, i) => {
        const v = gap * i;
        return [at(v), key === "success" ? pct(v) : key === "sec" ? Math.round(v) + "s" : `$${+v.toFixed(3)}`];
      });
      return { at, ticks };
    }
    const x = scale(xKey, L, R),
      y = scale(yKey, B, T);
    const points = data.map((m) => ({ ...m, x: x.at(m[xKey]), y: y.at(m[yKey]) }));
    const axisX = `${time ? "Seconds" : "USD"} per ${unit} →`;
    const axisY = resources ? `Seconds per ${unit}` : "Strict success";
    const grid =
      x.ticks
        .map(
          ([x, v]) =>
            `<path d="M${x} ${T}V${B}" stroke="#dde4db"/><text class="tick" x="${x}" y="${B + 20}" text-anchor="middle">${v}</text>`,
        )
        .join("") +
      y.ticks
        .map(
          ([y, v]) =>
            `<path d="M${L} ${y}H${R}" stroke="#dde4db"/><text x="${L - 8}" y="${y + 4}" text-anchor="end" class="tick">${v}</text>`,
        )
        .join("");
    // Keep coordinates exact, including ties. Place labels only where they fit; the
    // selector remains available for points that coincide or have no label.
    const order = [focus.value, "raw", "shake", "hybrid", "pi", "carry", "snap", "recent", ...ids];
    points.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const boxes = points.map((p) => [p.x - 8, p.y - 8, p.x + 8, p.y + 8]);
    const overlaps = ([l, t, r, b]) => boxes.some(([a, c, d, e]) => l < d && r > a && t < e && b > c);
    function label(p) {
      const text = short[p.id],
        width = text.length * (narrow ? 6.9 : 7.6) + 7;
      for (const [dx, dy] of [
        [13, 0],
        [-13 - width, 0],
        [-width / 2, -21],
        [-width / 2, 21],
        [14, -17],
        [-14 - width, -17],
        [14, 17],
        [-14 - width, 17],
      ]) {
        const left = p.x + dx,
          center = p.y + dy;
        const box = [left, center - 10, left + width, center + 10];
        if (left < L - 3 || left + width > w - 2 || center < T - 8 || center > B + 1 || overlaps(box)) continue;
        boxes.push(box);
        return `<text x="${left + 3}" y="${center + 4}" fill="${color(p.id)}">${text}</text>`;
      }
      return "";
    }
    const dots = points
      .map((p) => {
        const active = p.id === focus.value;
        const title = `${short[p.id]}: ${pct(p.success)}, ${usd(p.usd)}, ${sec(p.sec)} per ${unit}`;
        return `<g class="dot" data-id="${p.id}" role="button" tabindex="0" aria-pressed="${active}" aria-label="${title}"><circle class="halo" cx="${p.x}" cy="${p.y}" r="10" stroke="${active ? color(p.id) : "none"}" stroke-width="2" fill="transparent"/><circle cx="${p.x}" cy="${p.y}" r="${active ? 7 : 5.7}" fill="${color(p.id)}" stroke="#fffefa" stroke-width="1.5"/>${label(p)}</g>`;
      })
      .reverse()
      .join("");
    set(
      "plot",
      `<svg viewBox="0 0 ${w} ${h}" role="group" aria-label="${axisY} versus ${axisX}"><text class="axis-title" x="${L}" y="15">${axisY}</text>${grid}<text class="axis-title" text-anchor="middle" x="${(L + R) / 2}" y="${h - 5}">${axisX}</text>${dots}</svg>`,
    );
    set(
      "focus-body",
      `<div style="--tone:${color(selected.id)}"><strong>${pct(selected.success)}</strong><p class="measure">${selected.wins}/${selected.n} · ${usd(selected.usd)} · ${sec(selected.sec)}</p><p>${selected.wins || !perPass ? `Resources per ${unit}.` : "No passes. Cost and time per pass are undefined."} ${methods[selected.id].description.replace("Same planner as shake", "Reversible pruning").replace("shake plus", "pruning plus")}</p><a href="#${selected.id}">How it works →</a></div>`,
    );
    byId("plot-note").textContent =
      `${resources ? "Lower left uses less time and money. Success is shown for the selected policy." : "Upper left means more successes for less " + (time ? "time." : "money.")} Select a dot or use the menu. Some points nearly coincide. ${data.length < ids.length ? `${ids.length - data.length} policies with no passes are omitted from this view.` : ""}`;
  }
  for (const event of ["click", "keydown"])
    byId("plot").addEventListener(event, (e) => {
      const target = e.target.closest(".dot");
      if (!target || (event === "keydown" && !["Enter", " "].includes(e.key))) return;
      e.preventDefault();
      focus.value = target.dataset.id;
      drawPlot();
      if (event === "keydown")
        byId("plot").querySelector(`[data-id="${focus.value}"]`).focus({ preventScroll: true });
    });
  bindSwitch("model-pick", (id) => {
    pool = id;
    scorecard();
  });
  bindSwitch("unit-pick", (id) => {
    perPass = id === "pass";
    scorecard();
  });
  sort.onchange = scorecard;
  axes.onchange = focus.onchange = drawPlot;
  const priceIds = ["raw", "carry", "shake", "hybrid", "candidate", "pi"];
  const highest = Math.max(...priceIds.map((id) => panels.combined[id].usd));
  set(
    "price-bars",
    priceIds
      .map((id) => {
        const m = panels.combined[id];
        const breakdown = [m.fresh_usd, m.cached_usd, m.output_usd];
        const label = "Fresh, cached, output: " + breakdown.map(usd).join(", ");
        return `<div class="price-row"><b>${short[id]}</b><span role="img" title="${label}" aria-label="${label}">${breakdown.map((v) => `<i style="--size:${pct(v / highest)}"></i>`).join("")}</span>${usd(m.usd)}</div>`;
      })
      .join(""),
  );

  const brief = ["User", "Fix the login bug. Keep v1 clients working.", "#205d9e"];
  const report = ["Tool · tests", "5,000 lines of test output …", "#aa4225"];
  const finding = ["Assistant", "Three expiry tests failed.", "#066356"];
  const request = ["User", "Which error did the old client get?", "#205d9e"];
  const desks = {
    raw: [
      [brief, report, finding, request],
      "Both the question and the log are here. The exact error code is available without a lookup, but the entire report takes space.",
    ],
    pi: [
      [
        [
          "Generated handoff",
          "Fix login for v1. Three expiry tests fail. Check the boundary condition.",
          "#674794",
        ],
        request,
      ],
      "A handoff can preserve the diagnosis and lose a number. The author of this example didn’t know the next question.",
    ],
    shake: [
      [brief, ["Archived report", "Read the original via ref a41b239d.", "#aa4225"], finding, request],
      "Only the test output has been filed away. The exact error is one lookup away. The user’s requirement and the conclusion are still here.",
    ],
    hybrid: [
      [
        brief,
        ["Assistant note about the log", "v1 got 401 at exact expiry. Original: a41b239d.", "#674794"],
        finding,
        request,
      ],
      "In this example the agent kept the right detail. It could also keep the wrong one. Automatic pruning and a Pi summary remain available if it runs out of space.",
    ],
    recent: [
      [["Notice", "Earlier conversation available in history.", "#506460"], finding, request],
      "Keeping just the end is cheap. Both the requirement and the log are gone from view. The agent has to work out what to search for.",
    ],
  };
  function desk(id) {
    const [papers, note] = desks[id];
    set(
      "paper",
      papers.map(([role, text, tone]) => `<div style="--tone:${tone}"><b>${role}</b>${text}</div>`).join(""),
    );
    byId("desk-note").textContent = note;
    openCabinet(false);
  }
  function openCabinet(visible) {
    byId("cabinet").hidden = !visible;
    byId("open-log").setAttribute("aria-expanded", String(visible));
    byId("open-log").textContent = visible ? "Put away the original ↑" : "Look up the original log ↓";
  }
  byId("open-log").onclick = () => openCabinet(byId("cabinet").hidden);
  bindSwitch("desk-pick", desk);
  desk("raw");

  let actor = "astra";
  const project = byId("project-pick");
  const topics = [
    "Depot pricing",
    "Sound catalog",
    "Kiln scheduling",
    "Royalty pool",
    "Rolling stock",
    "Film bundles",
    "Solar co-op",
    "Book index",
    "Crate exchange",
    "Tile rendering",
    "Meter revisions",
    "Mural merge",
    "Rendering invoices",
    "Orchard logistics",
    "Experiment analysis",
    "Festival booking",
    "Release trains",
    "Museum catalog",
    "Design system",
    "Editor rollout",
  ];
  options(
    "project-pick",
    Object.fromEntries(
      Object.keys(titles).map((id, i) => [id, `${String(i + 1).padStart(2, "0")} · ${topics[i]}`]),
    ),
    "review-2",
  );
  function matrix() {
    const data = rows.filter((r) => r.actor === actor && r.project === project.value);
    byId("project-title").textContent = titles[project.value] + ".";
    const header = ["Policy", "1", "2", "3", "4", "Lookups", "USD", "Time"];
    const html = ids
      .map((id) => {
        const r = data.find((r) => r.arm === id),
          stages = r.phases;
        const lookups = stages.reduce((n, s) => n + (s?.[3] ?? 0), 0);
        const cells = Array.from({ length: 4 }, (_, i) => {
          const phase = stages[i];
          const [cls, text, meaning] =
            phase === null
              ? ["cap", "–", "not reached after project cap"]
              : !phase
                ? ["deadline", "?", "unknown"]
                : phase[0]
                  ? ["pass", "✓", "correct"]
                  : phase[1]
                    ? ["cap", "–", "capped"]
                    : ["miss", "×", "incorrect"];
          return `<i class="${cls}" aria-label="Round ${i + 1}: ${meaning}">${text}</i>`;
        }).join("");
        const head = ["Round", "Replies", "Lookups", "Archived", "Edit requests", "Cuts"];
        const table = stages.length
          ? `<table class="simple"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${stages
              .map((s, i) =>
                s === null
                  ? `<tr><th>${i + 1}</th><td colspan="5">Not reached after project cap</td></tr>`
                  : `<tr><th>${i + 1}</th>${s
                      .slice(2)
                      .map((n) => `<td>${n}</td>`)
                      .join("")}</tr>`,
              )
              .join(
                "",
              )}</tbody></table><p class="fine">Archived counts automatic replacements. Edit requests may not have been applied. Cuts count compaction events, not individual edits or summary requests.</p>`
          : "<p>900-second process deadline. A strict miss; per-round grades are unavailable. Cost is a lower bound.</p>";
        return `<button type="button" class="row" aria-expanded="false" aria-controls="detail-${id}"><span class="method">${short[id]}</span>${cells}<span>${stages.length ? lookups : "—"}</span><span>${usd(r.usd)}</span><span>${sec(r.sec)}</span></button><div class="detail" id="detail-${id}" hidden>${table}</div>`;
      })
      .join("");
    set(
      "matrix-rows",
      `<div class="matrix-head">${header.map((h) => `<span>${h}</span>`).join("")}</div>${html}`,
    );
  }
  byId("matrix-rows").addEventListener("click", (e) => {
    const row = e.target.closest("button");
    if (!row) return;
    const detail = byId(row.getAttribute("aria-controls"));
    detail.hidden = !detail.hidden;
    row.setAttribute("aria-expanded", String(!detail.hidden));
  });
  project.onchange = matrix;
  bindSwitch("matrix-pick", (id) => {
    actor = id;
    matrix();
  });
  matrix();

  const money = byId("money"),
    seconds = byId("seconds");
  let model = "combined";
  function budget() {
    const cost = +money.value / 100,
      time = +seconds.value;
    byId("money-val").value = "$" + cost.toFixed(2);
    byId("seconds-val").value = `${Math.floor(time / 60)}m ${time % 60}s`;
    const list = ids
      .map((id) => {
        const { n, wins } = panels[model][id];
        const count = rows.filter(
          (r) =>
            r.arm === id &&
            (model === "combined" || model === r.actor) &&
            r.outcome === "pass" &&
            r.usd <= cost &&
            r.sec <= time,
        ).length;
        return { id, n, wins, count };
      })
      .sort((a, b) => b.count - a.count || b.wins - a.wins);
    set(
      "budget-rows",
      list
        .map(
          ({ id, n, wins, count }) =>
            `<div class="budget-line" style="--tone:${color(id)};--end:${pct(wins / n)};--size:${pct(count / n)}"><b>${short[id]}</b><i aria-hidden="true"></i><span>${count}/${n}</span></div>`,
        )
        .join(""),
    );
  }
  money.oninput = seconds.oninput = budget;
  bindSwitch("budget-pick", (id) => {
    model = id;
    budget();
  });
  byId("budget-reset").onclick = () => {
    money.value = money.defaultValue;
    seconds.value = seconds.defaultValue;
    budget();
  };
  budget();
  document.documentElement.classList.add("ready");
  scorecard();
  if (window.ResizeObserver) {
    let lastWidth = 0;
    new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      if (w !== lastWidth) {
        lastWidth = w;
        drawPlot();
      }
    }).observe(byId("plot"));
  } else window.addEventListener("resize", drawPlot);
})();
