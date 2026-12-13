import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const asset = (path) => new URL(`../docs/${path}`, import.meta.url);
const html = readFileSync(asset("index.html"), "utf8");
const payload = readFileSync(asset("hard20.js"), "utf8");
const data = JSON.parse(payload.split("const hard20 = ")[1].trim().slice(0, -1));

test("all local assets and fragment links have targets", () => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, ref] of html.matchAll(/\s(?:src|href)="([^"]+)"/g)) {
    if (/^#[\w-]+$/.test(ref)) assert(ids.includes(ref.slice(1)), ref);
    if (/^[\w./-]+\.(?:png|svg|js|css|woff2)$/.test(ref)) assert(existsSync(asset(ref)), ref);
  }
  assert(existsSync(asset("preview.png")));
  assert(html.includes("https://github.com/zenworr/pi-context-study"));
  for (const key of Object.keys(data.methods)) assert(ids.includes(key), key);
});

test("scorecard and per-pass denominators agree with all 520 rows", () => {
  const { rows, panels, methods, titles } = data;
  assert.equal(Object.keys(methods).length, 13);
  assert.equal(Object.keys(titles).length, 20);
  assert.equal(rows.length, 520);
  assert.equal(new Set(rows.map((r) => [r.project, r.actor, r.arm].join("/"))).size, 520);
  assert.equal(rows.flatMap((r) => r.phases).length, 2064);
  assert.equal(rows.filter((r) => r.outcome === "deadline").length, 4);
  const close = (a, b) => (a == null ? assert.equal(b, null) : assert(Math.abs(a - b) < 1e-8));
  for (const [pool, summary] of Object.entries(panels))
    for (const [key, m] of Object.entries(summary)) {
      const group = rows.filter((r) => r.arm === key && (pool === "combined" || r.actor === pool));
      const wins = group.filter((r) => r.outcome === "pass").length;
      assert.equal(wins, m.wins);
      assert.equal(m.n, group.length);
      close(wins / m.n, m.success);
      for (const k of ["usd", "sec"]) {
        const sum = group.reduce((a, b) => a + b[k], 0);
        close(sum / m.n, m[k]);
        close(wins ? sum / wins : null, m[k + "_per_pass"]);
      }
      close(m.usd, m.fresh_usd + m.cached_usd + m.output_usd);
    }
});

test("non-JavaScript scorecard and the worked example agree with the data", () => {
  const section = html.split('id="scores"')[1].split("</table>")[0];
  const rows = [...section.matchAll(/<tr><th scope="row">(.*?)<\/tr>/gs)].map((m) => m[1]);
  const expected = Object.entries(data.panels.combined).sort(
    ([, a], [, b]) => b.wins - a.wins || a.usd - b.usd,
  );
  assert.equal(rows.length, expected.length);
  for (const [i, [id, m]] of expected.entries()) {
    // These links and one-line explanations also supply the interactive table and chart.
    const heading = rows[i].match(/<a href="#([^"]+)">([^<]+)<\/a>\s*<small>([^<]+)<\/small>/);
    assert.equal(heading?.[1], id);
    assert(heading[2].trim() && heading[3].trim());
    const cells = [...rows[i].matchAll(/<td>([^<]+)<\/td>/g)].map((cell) => cell[1]);
    assert.deepEqual(cells, [`${m.wins}/${m.n}`, `$${m.usd.toFixed(3)}`, `${Math.round(m.sec)}s`]);
  }
  for (const [arm, wanted] of Object.entries({
    raw: [3, 0],
    hybrid: [9, 12],
    shake: [12, 28],
    carry: [12, 42],
  })) {
    const r = data.rows.find((r) => r.project === "review-2" && r.actor === "astra" && r.arm === arm);
    assert.deepEqual(r.phases.at(-1).slice(2, 4), wanted);
  }
});
