// All inputs are local. `hard20` is built from the measurements by study/publish.py.
(() => {
  "use strict";
  const { panels, titles, rows } = hard20;
  const byId = (id) => document.getElementById(id);
  const set = (id, html) => {
    byId(id).innerHTML = html;
  };
  // Use the reader-facing names and explanations from the static scorecard in every view.
  const methods = Object.fromEntries(
    Array.from(byId("scores").querySelectorAll("tbody th"), (th) => {
      const link = th.querySelector("a");
      return [
        link.hash.slice(1),
        { name: link.textContent, description: th.querySelector("small").textContent },
      ];
    }),
  );
  const names = Object.fromEntries(Object.entries(methods).map(([id, method]) => [id, method.name]));
  const readings = {
    combined: byId("score-context").innerHTML,
    astra:
      "Three methods passed all 20 projects with Astra: full history, the hybrid and a usage meter paired with Pi summaries. Of those three, full history was fastest and cheapest on average, followed by the hybrid.",
    terra:
      "With Terra, full history passed 14 of 20 projects. Among the methods that made room, pruning led with eight passes. The hybrid had six. Four methods had no passes at all.",
  };
  const actors = { combined: "Both models", astra: "Astra", terra: "Terra" };
  const short = {
    ...names,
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
    set("score-context", readings[pool]);
    const table = list
      .map(
        ({
          id,
          wins,
          usd: cost,
          sec: time,
        }) => `<tr class="${id === "raw" ? "refrow" : id === "shake" || id === "hybrid" ? "lead" : ""}" style="--tone:${color(id)}">
      <th scope="row"><a href="#${id}">${names[id]}</a><small>${methods[id].description}</small></th>
      <td>${bar(wins, n, `${wins}/${n}`)}</td><td>${bar(cost, highCost, usd(cost))}</td><td>${bar(time, highSec, sec(time))}</td></tr>`,
      )
      .join("");
    set(
      "scores",
      `<table class="bars" aria-label="${actors[pool]}, project passes and average cost and time per ${per}"><thead><tr><th>Method</th><th>Passes</th><th>Cost</th><th>Time</th></tr></thead><tbody>${table}</tbody></table>`,
    );
    set(
      "denominator",
      perPass
        ? `Per pass: divide total cost and time for all ${n} attempts, including failures, by the number of passes. A dash means nothing passed. Costs use published API prices.`
        : `Per attempt: average cost and time across all ${n} attempts, including failures. We estimated costs using published API prices.`,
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
    const axisY = resources ? `Seconds per ${unit}` : "Project pass rate";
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
      `<div style="--tone:${color(selected.id)}"><strong>${pct(selected.success)}</strong><p class="measure">${selected.wins}/${selected.n} · ${usd(selected.usd)} · ${sec(selected.sec)}</p><p>${selected.wins || !perPass ? `Cost and time per ${unit}.` : "No passes, so there’s no cost or time per pass."} ${methods[selected.id].description}</p><a href="#${selected.id}">How it works →</a></div>`,
    );
    byId("plot-note").textContent =
      `${actors[pool]} · per ${unit}. Each dot is one method. ${resources ? "Lower left means faster and cheaper." : "Upper left means more passes for less " + (time ? "time." : "money.")} Select a dot or use the menu to see the numbers. Some dots overlap.${data.length < ids.length ? ` ${ids.length - data.length} methods with no passes are omitted from this view.` : ""}`;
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

  const brief = ["You", "Fix the login bug. The old app still needs to work.", "#205d9e"];
  const report = ["Test report · 5,000 lines", "… Old app: expected 200, got 401 at 12:00 …", "#aa4225"];
  const finding = ["Agent", "Three login tests failed. I fixed the bug and now they pass.", "#066356"];
  const request = ["You", "What error code did the old app get before the fix?", "#205d9e"];
  const desks = {
    raw: [
      [brief, report, finding, request],
      "The model can read the code directly: 401. We’ve shown just the relevant line here, but all 5,000 lines take up room.",
    ],
    pi: [
      [
        [
          "Summary",
          "Fixed a login bug affecting the old app. Three tests failed before the fix and now pass.",
          "#674794",
        ],
        request,
      ],
      "The summary says what was fixed. It leaves out the code, so the agent needs to find the original report.",
    ],
    shake: [
      [brief, ["Test report", "Filed away. Look up report A17.", "#aa4225"], finding, request],
      "Your instruction and the agent’s reply are unchanged. Where the report used to be, there’s a reference the agent can follow.",
    ],
    hybrid: [
      [
        brief,
        ["Agent’s note", "Old app got 401 when the login expired. Report A17.", "#674794"],
        finding,
        request,
      ],
      "This time the agent chose to keep the code. Had you asked for the exact time instead, it would still need the report.",
    ],
    recent: [
      [["Notice", "Earlier messages are available in the saved conversation.", "#506460"], finding, request],
      "The model sees the last exchange, but neither your original instruction nor the report. What would you search for?",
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
    byId("open-log").textContent = visible ? "Hide the report ↑" : "Look up the original report ↓";
  }
  byId("open-log").onclick = () => openCabinet(byId("cabinet").hidden);
  bindSwitch("desk-pick", desk);
  desk("raw");

  let actor = "astra";
  const project = byId("project-pick");
  const topics = {
    "code-0": ["Depot pricing", "Recreate the prices a depot would have quoted on earlier dates."],
    "code-1": ["Sound catalog", "Combine several editors’ updates into the catalog a listener would see."],
    "code-2": ["Kiln scheduling", "Work out which jobs can run in a single kiln and when."],
    "code-3": ["Royalty pool", "Divide royalties to the cent after correcting who owns what."],
    "config-0": [
      "Train scheduling",
      "Assign trains to routes under changing rules and keep one train in reserve.",
    ],
    "config-1": [
      "Film bundles",
      "Choose eligible film versions and language tracks, then calculate royalties.",
    ],
    "config-2": [
      "Solar co-op",
      "Recalculate six months of bills after corrections to meter readings and credits.",
    ],
    "config-3": ["Book index", "Fit revised sections into a printed book and update its index."],
    "trace-0": ["Crate exchange", "Compare the expected and recorded crate balances after a system failure."],
    "trace-1": [
      "Tile rendering",
      "Determine when each rendering job can finish after correcting the event log.",
    ],
    "trace-2": ["Meter revisions", "Decide which late meter readings still count as corrected events arrive."],
    "trace-3": ["Mural edits", "Merge changes made offline and determine which edits remain visible."],
    "ledger-0": ["Rendering invoices", "Rebuild a day’s usage and find the cheapest billing plan."],
    "ledger-1": [
      "Orchard logistics",
      "Trace fruit shipments through two depots to find shortages and refunds.",
    ],
    "ledger-2": [
      "Experiment analysis",
      "Recalculate an experiment after correcting which devices belong to each household.",
    ],
    "ledger-3": [
      "Festival booking",
      "Choose a festival lineup and check what happens if a booking falls through.",
    ],
    "review-0": [
      "Software releases",
      "Choose compatible versions of four programs and plan a gradual upgrade.",
    ],
    "review-1": ["Museum catalog", "Schedule a museum catalog launch around four teams’ calendars."],
    "review-2": ["Design system", "Find the cheapest test plan that covers two possible versions of an app."],
    "review-3": [
      "Editor rollout",
      "Decide whether to release an editor change after revisiting the autosave experiment.",
    ],
  };
  options(
    "project-pick",
    Object.fromEntries(
      Object.keys(titles).map((id, i) => [id, `${String(i + 1).padStart(2, "0")} · ${topics[id][0]}`]),
    ),
    "review-2",
  );
  function matrix() {
    const data = rows.filter((r) => r.actor === actor && r.project === project.value);
    byId("project-title").textContent = topics[project.value][1];
    const header = ["Method", "1", "2", "3", "4", "Lookups", "USD", "Time"];
    const html = ids
      .map((id) => {
        const r = data.find((r) => r.arm === id),
          stages = r.phases;
        const lookups = stages.reduce((n, s) => n + (s?.[3] ?? 0), 0);
        const cells = Array.from({ length: 4 }, (_, i) => {
          const phase = stages[i];
          const [cls, text, meaning] =
            phase === null
              ? ["cap", "–", "not reached before the project limit"]
              : !phase
                ? ["deadline", "?", "unknown"]
                : phase[0]
                  ? ["pass", "✓", "correct"]
                  : phase[1]
                    ? ["cap", "–", "reply or tool limit reached"]
                    : ["miss", "×", "incorrect"];
          return `<i class="${cls}" aria-label="Round ${i + 1}: ${meaning}">${text}</i>`;
        }).join("");
        const head = ["Round", "Replies", "Lookups", "Filed", "Edits", "Cuts"];
        const table = stages.length
          ? `<table class="simple"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${stages
              .map((s, i) =>
                s === null
                  ? `<tr><th>${i + 1}</th><td colspan="5">Project limit reached before this round</td></tr>`
                  : `<tr><th>${i + 1}</th>${s
                      .slice(2)
                      .map((n) => `<td>${n}</td>`)
                      .join("")}</tr>`,
              )
              .join(
                "",
              )}</tbody></table><p class="fine">Filed: tool results put away automatically. Edits: requests to change individual messages, not the number of messages changed. Cuts: times Pi compacted the conversation, excluding pruning and voluntary edits.</p>`
          : "<p>The project hit the 15-minute deadline and failed. We don’t know which rounds passed. The cost shown is a lower bound.</p>";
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
