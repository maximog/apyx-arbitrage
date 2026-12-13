// Claim-timing analysis for apyUSD flexible unlocks.
// Fee model = on-chain contracts (verified source, Ethereum mainnet):
//   UnlockReceipt 0x9bf51F33955EC70f87C4b5C49441815589043237, FeeCurveLib.fee():
//     tHat = (elapsed − minDuration) / (maxDuration − minDuration)          (clamped to [0, 1])
//     c(t) = maxFee − (maxFee − minFee) · tHat^k                           (claim fee on escrowed assets)
//   ApyUSD vault 0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A charges unlockingFee u upfront on
//   unlock: escrow = gross / (1 + u).
//   Total cost vs gross apxUSD value: cost(t) = 1 − (1 − c(t)) / (1 + u)
//   r(t)   = (1 − cost(t)) / (1 − d) − 1        (d = purchase discount to gross apxUSD redemption value)
//   APY(t) = (1 + r(t))^(365 / t) − 1          (same compounding convention as the base site)
import { feeImpliedApy, feeImpliedApr, feeImpliedLimit, feeImpliedSchedule, feeImpliedCrossing } from "./sell-math.js";
const $ = (id) => document.getElementById(id);
const NAVY = "#14213d", BLUE = "#2b4bb3", GRID = "#dfe3ec", MUTED = "#5b6475", GREEN = "#1d7a46";
const STEPS = 1200;

const state = { live: null, native: null };
let feeApyStep = 0.5;
let chainP = null; // on-chain fee curve (fractions); drives the top-panel recommendation independently of the form

// On-chain fee parameters (fallback = values read 29 Oct 2026; refreshed live below)
const RECEIPT = "0x9bf51F33955EC70f87C4b5C49441815589043237";
const VAULT = "0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A";
const RPCS = ["https://ethereum-rpc.publicnode.com", "https://1rpc.io/eth"];
const FALLBACK = { minFee: 0, maxFee: 2.5, tMin: 3, tMax: 20, k: 0.75, vaultFee: 0.1 };

async function ethCall(to, data) {
  for (const url of RPCS) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }) });
      const j = await res.json();
      if (j.result && j.result.length > 2) return j.result;
    } catch {}
  }
  throw new Error("eth_call failed");
}
const word = (hex, i) => BigInt("0x" + hex.slice(2 + 64 * i, 2 + 64 * (i + 1)));
const wadPct = (w) => Number(w) / 1e16;

async function loadOnchain() {
  const [curve, uf] = await Promise.all([ethCall(RECEIPT, "0x856695ea"), ethCall(VAULT, "0xceacd9d9")]); // feeCurve(), unlockingFee()
  const v = { minFee: wadPct(word(curve, 0)), maxFee: wadPct(word(curve, 1)), tMin: Number(word(curve, 2)) / 86400,
    tMax: Number(word(curve, 3)) / 86400, k: Number(word(curve, 4)) / 1e18, vaultFee: wadPct(word(uf, 0)) };
  return v;
}

function applyChain(v) {
  const set = (id, x) => { $(id).value = +x.toFixed(6); };
  set("pMaxFee", v.maxFee); set("pMinFee", v.minFee); set("pK", v.k); set("pVaultFee", v.vaultFee);
  set("pMinDays", v.tMin); set("pMaxDays", v.tMax);
  window.APYX_CURVE = { minFee: v.minFee / 100, vaultFee: v.vaultFee / 100 };
  chainP = { maxFee: v.maxFee / 100, minFee: v.minFee / 100, k: Math.min(10, Math.max(0.1, v.k)), u: v.vaultFee / 100,
    tMin: Math.max(0.1, v.tMin), tMax: Math.max(v.tMin + 0.1, v.tMax) };
  const rt = $("redeemFeeNote"); if (rt) rt.textContent = `${trimPct(v.vaultFee / 100)} vault fee + ${trimPct(v.minFee / 100)} claim fee`;
}

function params() {
  const n = (id, fb) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : fb; };
  let tMin = Math.max(0.1, n("pMinDays", 3));
  let tMax = Math.max(tMin + 0.1, n("pMaxDays", 20));
  let dMin = Math.max(0, n("pDMin", 1.5)) / 100;
  let dMax = Math.max(dMin + 0.001, n("pDMax", 4.5) / 100);
  return {
    d: Math.min(0.99, Math.max(0, liveFollow() ? liveClamped() : n("pDiscount", 3) / 100)),
    pos: Math.max(0, n("pPosition", 10000)),
    maxFee: Math.max(0, n("pMaxFee", 2.5)) / 100,
    minFee: Math.max(0, n("pMinFee", 0)) / 100,
    k: Math.min(10, Math.max(0.1, n("pK", 0.75))),
    u: Math.max(0, n("pVaultFee", 0.1)) / 100,
    tMin, tMax, dMin, dMax,
    alt: Math.max(0, n("pAltApr", 13.5)) / 100,
    exit: n("pExitDay", NaN),
  };
}

// Receipt claim fee, mirroring FeeCurveLib.fee() (tHat floored to 1e-18 like the contract; powWad ≈ Math.pow)
function claimFee(p, t) {
  if (t >= p.tMax) return p.minFee;
  if (t <= p.tMin) return p.maxFee;
  const tHat = Math.floor(((t - p.tMin) / (p.tMax - p.tMin)) * 1e18) / 1e18;
  return p.maxFee - (p.maxFee - p.minFee) * Math.pow(tHat, p.k);
}
// Total cost as a share of gross apxUSD value (vault unlockingFee + receipt claim fee)
const fee = (p, t) => 1 - (1 - claimFee(p, t)) / (1 + p.u);
const ret = (p, d, t) => (1 - fee(p, t)) / (1 - d) - 1;
const apy = (r, t) => (r <= -1 ? -1 : Math.pow(1 + r, 365 / t) - 1);

function optimum(p, d) {
  let best = { t: p.tMax, r: ret(p, d, p.tMax) };
  best.apy = apy(best.r, best.t);
  for (let i = 0; i <= STEPS; i++) {
    const t = p.tMin + (p.tMax - p.tMin) * (i / STEPS);
    const r = ret(p, d, t), a = apy(r, t);
    if (a > best.apy + 1e-12) best = { t, r, apy: a };
  }
  return best;
}

function bisect(pred, lo = 0, hi = 0.6) {
  if (!pred(hi)) return NaN;
  if (pred(lo)) return lo;
  for (let i = 0; i < 50; i++) { const m = (lo + hi) / 2; pred(m) ? (hi = m) : (lo = m); }
  return hi;
}

const pct = (v, dg = 2) => (Number.isFinite(v) ? `${(v * 100).toFixed(dg)}%` : "--");
// All position sizes and profits are in apxUSD (the token you spend), never converted to USD.
const num = (v) => (Number.isFinite(v) ? `${v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "--");
const apx = (v) => (Number.isFinite(v) ? `${num(v)} apxUSD` : "--");
const days = (t) => `${t.toFixed(1)} days`;
const trimPct = (v) => `${+(v * 100).toFixed(2)}%`;

function niceTicks(lo, hi, n = 5) {
  const span = hi - lo || 1, raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) || 10 * mag;
  const out = []; for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

// Generic single-series SVG line chart
function lineChart(el, o) {
  const W = el.clientWidth || 880, H = o.height || 320;
  const m = { l: 56, r: o.rightFmt ? 76 : 24, t: 28, b: 34 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const [x0, x1] = o.xDomain;
  const yv = o.includeZero ? [...o.ys, 0] : o.ys;
  let y0 = o.yDomain ? o.yDomain[0] : Math.min(...yv), y1 = o.yDomain ? o.yDomain[1] : Math.max(...yv);
  if (!o.yDomain) { const pad = (y1 - y0) * 0.12 || Math.abs(y1) * 0.1 || 1; y0 -= pad; y1 += pad; }
  const yt = o.yTicks || niceTicks(y0, y1, 5);
  if (!o.yDomain) { y0 = Math.min(y0, yt[0]); y1 = Math.max(y1, yt[yt.length - 1]); }
  const X = (x) => m.l + ((x - x0) / (x1 - x0)) * iw;
  const Y = (y) => m.t + (1 - (y - y0) / (y1 - y0)) * ih;
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${o.label || "chart"}">`;
  for (const v of yt) {
    s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="${GRID}"/>`;
    s += `<text x="${m.l - 10}" y="${Y(v) + 4}" text-anchor="end" class="tk">${o.yFmt(v)}</text>`;
    if (o.rightFmt) s += `<text x="${W - m.r + 10}" y="${Y(v) + 4}" class="tk">${o.rightFmt(v)}</text>`;
  }
  if (y0 < 0 && y1 > 0) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(0)}" y2="${Y(0)}" stroke="#9aa3b5"/>`;
  s += `<line x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}" stroke="#9aa3b5"/>`;
  for (const v of o.xTicks || niceTicks(x0, x1, 6)) {
    s += `<line x1="${X(v)}" x2="${X(v)}" y1="${m.t + ih}" y2="${m.t + ih + 5}" stroke="#9aa3b5"/>`;
    s += `<text x="${X(v)}" y="${m.t + ih + 20}" text-anchor="middle" class="tk">${o.xFmt(v)}</text>`;
  }
  if (Number.isFinite(o.marker) && o.marker >= x0 && o.marker <= x1)
    s += `<line x1="${X(o.marker)}" x2="${X(o.marker)}" y1="${m.t}" y2="${m.t + ih}" stroke="${MUTED}" stroke-dasharray="5 4"/>`;
  const cy = (y) => Math.min(Math.max(y, y0), y1);
  const d = o.xs.map((x, i) => `${i ? "L" : "M"}${X(x).toFixed(1)},${Y(cy(o.ys[i])).toFixed(1)}`).join("");
  if (o.fillZero) {
    const z = Y(Math.min(Math.max(0, y0), y1)), id = el.id || "c";
    const area = `${d}L${X(o.xs[o.xs.length - 1]).toFixed(1)},${z}L${X(o.xs[0]).toFixed(1)},${z}Z`;
    s += `<defs><clipPath id="${id}-up"><rect x="${m.l}" y="${m.t}" width="${iw}" height="${Math.max(0, z - m.t)}"/></clipPath>`;
    s += `<clipPath id="${id}-dn"><rect x="${m.l}" y="${z}" width="${iw}" height="${Math.max(0, m.t + ih - z)}"/></clipPath></defs>`;
    s += `<path d="${area}" fill="rgba(29,122,70,.16)" clip-path="url(#${id}-up)"/><path d="${area}" fill="rgba(180,35,44,.14)" clip-path="url(#${id}-dn)"/>`;
    if (y0 <= 0 && y1 >= 0) s += `<line x1="${m.l}" x2="${W - m.r}" y1="${z}" y2="${z}" stroke="${NAVY}" stroke-width="1.5"/>`;
  }
  for (const vm of o.vmarks || []) {
    if (!Number.isFinite(vm.x) || vm.x < x0 || vm.x > x1) continue;
    const vx = X(vm.x), right = vx < m.l + iw * 0.75;
    s += `<line x1="${vx}" x2="${vx}" y1="${m.t}" y2="${m.t + ih}" stroke="${vm.color || MUTED}" stroke-dasharray="5 4"/>`;
    if (vm.label) s += `<text x="${vx + (right ? 6 : -6)}" y="${m.t + 12 + (vm.row || 0) * 16}" text-anchor="${right ? "start" : "end"}" class="bl">${vm.label}</text>`;
  }
  s += `<path d="${d}" fill="none" stroke="${BLUE}" stroke-width="3" stroke-linejoin="round"/>`;
  for (const pt of o.points || []) {
    if (pt.x < x0 || pt.x > x1) continue;
    const px = X(pt.x), py = Y(cy(pt.y));
    s += `<circle cx="${px}" cy="${py}" r="${pt.big ? 6 : 4}" fill="${pt.big ? "#fff" : BLUE}" stroke="${BLUE}" stroke-width="${pt.big ? 3 : 0}"/>`;
    if (pt.label) {
      const right = px < m.l + iw * 0.8;
      const above = pt.below ? 22 : -10;
      s += `<text x="${px + (right ? 10 : -10)}" y="${py + above}" text-anchor="${right ? "start" : "end"}" class="pl">${pt.label}</text>`;
    }
  }
  s += `</svg>`;
  el.innerHTML = s;
}

// Chart discount range follows the selected discount and the fee curve's thresholds unless edited by hand
let rangeTouched = false, exitTouched = false, posTouched = false;
function autoRange(p) {
  const eps = (p.tMax - p.tMin) / STEPS * 1.5;
  const dHigh = bisect((d) => optimum(p, d).t < p.tMax - eps);
  const a = Math.min(p.d, Number.isFinite(dHigh) ? dHigh : p.d, fee(p, p.tMax));
  const b = Math.max(p.d, fee(p, p.tMin));
  const lo = Math.max(0, Math.floor((a * 100 - 0.5) * 2) / 2), hi = Math.ceil((b * 100 + 1) * 2) / 2;
  $("pDMin").value = lo.toFixed(1); $("pDMax").value = hi.toFixed(1);
  p.dMin = lo / 100; p.dMax = Math.max(p.dMin + 0.001, hi / 100);
}
const dayLbl = (t) => `${+t.toFixed(1)}`;
function hoursLbl(t) {
  let dd = Math.floor(t), h = Math.round((t - dd) * 24); if (h === 24) { dd += 1; h = 0; }
  return `${dd} d ${h} h`;
}

function render() {
  const p = params();
  if (!rangeTouched) autoRange(p);
  $("rangeHint").textContent = rangeTouched ? "manual" : "auto"; $("rangeHint").classList.toggle("off", rangeTouched);
  $("posHint").textContent = posTouched ? "manual" : "= top input"; $("posHint").classList.toggle("off", posTouched);
  $("cpK").textContent = +p.k.toFixed(3);
  $("feeAxis").textContent = `Days since unlock started · claims open on day ${dayLbl(p.tMin)} · fee floor from day ${dayLbl(p.tMax)}`;
  const sel = optimum(p, p.d);
  $("cpFeeTag").textContent = `FLEXIBLE UNLOCK · TOTAL COST ${pct(fee(p, p.tMin))} → ${pct(fee(p, p.tMax))} · k ${+p.k.toFixed(3)} · DAY ${+p.tMin.toFixed(1)}–${+p.tMax.toFixed(1)}`;

  // 0. Fee curve: total cost vs claim day
  {
    const fx = [], fy = [];
    for (let i = 0; i <= 200; i++) { const t = p.tMin + (p.tMax - p.tMin) * (i / 200); fx.push(t); fy.push(fee(p, t)); }
    const marks = [...new Set([p.tMin, ...niceTicks(p.tMin, p.tMax, 4).filter((t) => t > p.tMin + 0.6 && t < p.tMax - 0.6), p.tMax])];
    const top = Math.max(fee(p, p.tMin), 0.001);
    lineChart($("chartFee"), {
      label: "Total unlock cost vs claim day", xs: fx, ys: fy, xDomain: [p.tMin, p.tMax], yDomain: [0, top * 1.25],
      xTicks: marks, xFmt: (v) => `${+v.toFixed(1)}`, yFmt: (v) => pct(v, 1), height: 280,
      points: marks.map((t, i) => ({ x: t, y: fee(p, t), label: pct(fee(p, t)), below: i > 0 && i < marks.length - 1 })),
    });
    $("sFeeMax").textContent = trimPct(p.maxFee);
    $("sFeeMaxSub").textContent = `Receipt claim fee on day ${+p.tMin.toFixed(1)}; excludes the ${trimPct(p.u)} vault fee`;
    $("sFeeK").textContent = `k = ${+p.k.toFixed(3)}`;
    $("sFeeKSub").textContent = p.k < 1 ? "Concave: declines faster at first" : p.k > 1 ? "Convex: declines slower at first" : "Linear decline";
    $("sFeeDays").textContent = `${+p.tMin.toFixed(1)} / ${+p.tMax.toFixed(1)} days`;
    $("sFeeDaysSub").textContent = "First claim / fee floor";
  }

  renderFeeApy(p);

  // 1. Optimal claim time vs discount
  const N = 240, ds = [], ts = [];
  for (let i = 0; i <= N; i++) { const d = p.dMin + (p.dMax - p.dMin) * (i / N); ds.push(d); ts.push(optimum(p, d).t); }
  const eps = (p.tMax - p.tMin) / STEPS * 1.5;
  const dHigh = bisect((d) => optimum(p, d).t < p.tMax - eps);
  const dLow = bisect((d) => optimum(p, d).t <= p.tMin + eps);
  const labelPts = niceTicks(p.dMin, p.dMax, 6).filter((d) => d > p.dMin && d < p.dMax).map((d) => ({ x: d, y: optimum(p, d).t }));
  const tTicks = niceTicks(0, p.tMax, 4); if (!tTicks.includes(+p.tMin.toFixed(6))) tTicks.push(p.tMin);
  lineChart($("chartOptimal"), {
    label: "Optimal claim days vs discount", xs: ds, ys: ts, xDomain: [p.dMin, p.dMax], yDomain: [0, p.tMax * 1.08],
    yTicks: [...new Set(tTicks)].sort((a, b) => a - b), xFmt: (v) => `${(v * 100).toFixed(1)}%`, yFmt: (v) => `${+v.toFixed(1)}`,
    marker: p.d, height: 340,
    points: [...labelPts, { x: p.d, y: sel.t, big: true, label: days(sel.t) }],
  });
  $("sThrHigh").textContent = Number.isFinite(dHigh) ? `${pct(dHigh)} discount` : "none";
  $("sThrHighSub").textContent = `Below it, wait the full ${+p.tMax.toFixed(1)} days`;
  $("sThrLow").textContent = Number.isFinite(dLow) ? `${pct(dLow)} discount` : "none";
  $("sThrLowSub").textContent = p.k < 1 ? `Above it, claim on day ${+p.tMin.toFixed(1)} (the curve only approaches it, since the fee drops steeply right after day ${+p.tMin.toFixed(1)})` : `Above it, claim on day ${+p.tMin.toFixed(1)}`;
  $("sSelLabel").textContent = `At a ${trimPct(p.d)} discount`;
  $("sOptDays").textContent = days(sel.t);

  // Example cards
  const full = { t: p.tMax, r: ret(p, p.d, p.tMax) }; full.apy = apy(full.r, full.t);
  $("exTitle").textContent = `Your trade: ${apx(p.pos)} bought at a ${trimPct(p.d)} discount`;
  $("exApy").textContent = `${pct(sel.apy, 1)} APY equivalent`;
  $("exApy").classList.toggle("neg", sel.r < 0);
  $("exRet").textContent = `${pct(sel.r)} trade return over ${sel.t.toFixed(1)} days · fee ${pct(fee(p, sel.t))}`;
  $("exUsd").textContent = apx(p.pos * sel.r);
  $("exUsd").classList.toggle("neg", sel.r < 0);
  $("exUsdSub").textContent = `on ${apx(p.pos)} if claimed on day ${sel.t.toFixed(1)}`;
  $("exFull").textContent = `Waiting the full ${+p.tMax.toFixed(1)} days: ${apx(p.pos * full.r)} (${pct(full.r)}, ${pct(full.apy, 1)} APY eq.)`;

  // 2/3. Return and APY vs claim day at selected discount
  const tx = [], rr = [], aa = [];
  for (let i = 0; i <= 200; i++) { const t = p.tMin + (p.tMax - p.tMin) * (i / 200); tx.push(t); const r = ret(p, p.d, t); rr.push(r); aa.push(apy(r, t)); }
  const dayTicks = niceTicks(p.tMin, p.tMax, 6).filter((t) => t >= p.tMin && t <= p.tMax);
  lineChart($("chartReturn"), {
    label: "Trade return vs claim day", xs: tx, ys: rr, xDomain: [p.tMin, p.tMax], xTicks: dayTicks,
    xFmt: (v) => `${+v.toFixed(1)}d`, yFmt: (v) => pct(v, 2), rightFmt: (v) => num(v * p.pos).replace(".00", ""),
    height: 260, marker: sel.t,
    points: [{ x: sel.t, y: sel.r, big: true, label: `${pct(sel.r)} · ${apx(p.pos * sel.r)}` }, { x: p.tMax, y: full.r }],
  });
  const aMax = Math.max(...aa), aMin = Math.min(...aa);
  const capLo = Math.max(aMin, -1), padA = (aMax - capLo) * 0.15 || 0.05;
  lineChart($("chartApy"), {
    label: "APY vs claim day", xs: tx, ys: aa, xDomain: [p.tMin, p.tMax], xTicks: dayTicks,
    yDomain: [capLo - padA, aMax + padA], yTicks: niceTicks(capLo - padA, aMax + padA, 5),
    xFmt: (v) => `${+v.toFixed(1)}d`, yFmt: (v) => pct(v, 0), height: 260, marker: sel.t,
    points: [{ x: sel.t, y: sel.apy, big: true, label: `${pct(sel.apy, 1)} @ ${sel.t.toFixed(1)}d`, below: true }],
  });

  renderBreakeven(p, sel, tx, rr);

  // 4. Profit vs discount at optimal claim
  const pr = ds.map((d) => optimum(p, d).r);
  lineChart($("chartProfit"), {
    label: "Profit vs discount", xs: ds, ys: pr, xDomain: [p.dMin, p.dMax],
    xFmt: (v) => `${(v * 100).toFixed(1)}%`, yFmt: (v) => pct(v, 1), rightFmt: (v) => num(v * p.pos).replace(".00", ""),
    height: 300, marker: p.d,
    points: [...labelPts.map((q) => ({ x: q.x, y: optimum(p, q.x).r })), { x: p.d, y: sel.r, big: true, label: `${pct(sel.r)} · ${apx(p.pos * sel.r)}` }],
  });

  // Break-evens
  $("sBeMin").textContent = pct(fee(p, p.tMin));
  $("sBeMinSub").textContent = `Claim on day ${+p.tMin.toFixed(1)}: ${trimPct(p.maxFee)} claim fee + ${trimPct(p.u)} vault fee`;
  $("sBeMax").textContent = pct(fee(p, p.tMax));
  $("sBeMaxSub").textContent = `Claim on day ${+p.tMax.toFixed(1)}: ${trimPct(p.minFee)} claim fee + ${trimPct(p.u)} vault fee`;
  const dAlt = bisect((d) => optimum(p, d).apy >= p.alt);
  const dAltFull = 1 - (1 - fee(p, p.tMax)) / Math.pow(1 + p.alt, p.tMax / 365);
  $("sBeAlt").textContent = pct(dAlt);
  $("sBeAltSub").textContent = `Best-case APY eq. ≥ ${trimPct(p.alt)} alternative`;
  $("cpNote").textContent = `This optimizes annualized trade return, not total profit or present value at a fixed ${trimPct(p.alt)} APR. Realizing the annualized rate requires comparable reinvestment opportunities after each claim. With only a ${trimPct(p.alt)} APR alternative, waiting the full ${+p.tMax.toFixed(1)} days maximizes total profit; its theoretical break-even discount is ${pct(dAltFull)}. Not a promised yield.`;
}

function dh(t) {
  let d = Math.floor(t + 1e-9), h = Math.round((t - d) * 24);
  if (h === 24) { d += 1; h = 0; }
  return h === 0 ? `${d}d` : `${d}d ${h}h`;
}

function renderFeeApy(p) {
  const el = $("chartFeeApy");
  if (!el) return;
  const escrow = p.d < 1 ? p.pos / ((1 - p.d) * (1 + p.u)) : NaN;
  const rows = feeImpliedSchedule(p, feeApyStep, escrow);
  const lim = feeImpliedLimit(p);
  const midT = +((p.tMin + p.tMax) / 2).toFixed(1);
  const midApy = feeImpliedApy(p, midT), midApr = feeImpliedApr(p, midT);
  const startApy = feeImpliedApy(p, p.tMin), startApr = feeImpliedApr(p, p.tMin);

  $("bFaStartLbl").textContent = `Earliest claim (day ${dayLbl(p.tMin)})`;
  $("bFaStart").textContent = Number.isFinite(startApy) ? `${pct(startApy, 1)} APY` : "--";
  $("bFaStartSub").textContent = `Fee ${trimPct(p.maxFee)} · ${dh(p.tMax - p.tMin)} left · ${pct(startApr, 1)} APR`;
  $("bFaMidLbl").textContent = `Mid-cooldown (day ${dayLbl(midT)})`;
  $("bFaMid").textContent = Number.isFinite(midApy) ? `${pct(midApy, 1)} APY` : "--";
  $("bFaMidSub").textContent = `Fee ${pct(claimFee(p, midT))} · ${dh(p.tMax - midT)} left · ${pct(midApr, 1)} APR`;
  $("bFaFloorLbl").textContent = `Approaching floor (day ${dayLbl(p.tMax)})`;
  $("bFaFloor").textContent = Number.isFinite(lim.apy) ? `${pct(lim.apy, 1)} APY` : "--";
  $("bFaFloorSub").textContent = `Limit as t → ${dayLbl(p.tMax)}d · ${pct(lim.apr, 1)} APR`;

  const stepTxt = feeApyStep === 0.5 ? "12h" : "24h";
  $("feeApyAxis").innerHTML = `Days since unlock started · markers every ${stepTxt} · <span class="lg lg-b">implied APY</span>${p.alt > 0 ? ` <span class="lg lg-opp">alternative APR (${trimPct(p.alt)})</span>` : ""}`;

  // Table
  $("buyFeeApyRows").innerHTML = rows.map((r) => {
    const dayCell = r.isLimit
      ? `Day ${dayLbl(r.t)} <small>limit t → ${dayLbl(r.t)}⁻</small><span class="tag">floor</span>`
      : `Day ${dayLbl(r.t)} <small>${dh(r.t)}</small>`;
    const remCell = r.isLimit ? "→ 0h" : dh(r.remaining);
    const apxCell = Number.isFinite(r.feeSavedApx) ? num(r.feeSavedApx) : "--";
    return `<tr class="${r.isLimit ? "lim-row" : ""}"><td>${dayCell}</td><td>${remCell}</td><td>${pct(r.claimFee, 3)}</td><td>${apxCell}</td><td class="apy-strong">${pct(r.apy, 1)}</td><td>${pct(r.apr, 1)}</td></tr>`;
  }).join("");

  // SVG chart
  const W = el.clientWidth || 880, H = W < 520 ? 250 : 300;
  const mg = { l: 56, r: 24, t: 26, b: 34 }, iw = W - mg.l - mg.r, ih = H - mg.t - mg.b;
  const xs = [], ys = [];
  for (let i = 0; i <= 240; i++) {
    const t = p.tMin + (p.tMax - p.tMin) * (i / 240);
    xs.push(t);
    ys.push(feeImpliedApy(p, t));
  }
  const finiteYs = ys.filter(Number.isFinite);
  const topRaw = Math.max(...finiteYs, p.alt > 0 ? p.alt : 0, 0.1);
  const yt = niceTicks(0, topRaw * 1.15, 5);
  const y0 = 0, y1 = Math.max(topRaw * 1.12, yt[yt.length - 1]);
  const X = (x) => mg.l + ((x - p.tMin) / (p.tMax - p.tMin)) * iw;
  const Y = (y) => mg.t + (1 - (Math.min(Math.max(y, y0), y1) - y0) / (y1 - y0)) * ih;
  const path = xs.map((x, i) => `${i ? "L" : "M"}${X(x).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join("");
  const cross = p.alt > 0 ? feeImpliedCrossing(p, p.alt) : { never: true, always: false, from: null, to: null };

  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Implied APY of paying the claim fee early">`;
  for (const v of yt) {
    s += `<line x1="${mg.l}" x2="${W - mg.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="${GRID}"/>`;
    s += `<text x="${mg.l - 10}" y="${Y(v) + 4}" text-anchor="end" class="tk">${pct(v, 0)}</text>`;
  }
  s += `<line x1="${mg.l}" x2="${W - mg.r}" y1="${mg.t + ih}" y2="${mg.t + ih}" stroke="#9aa3b5"/>`;
  const marks = [...new Set([p.tMin, ...niceTicks(p.tMin, p.tMax, 6).filter((t) => t > p.tMin + 0.5 && t < p.tMax - 0.5), p.tMax])];
  for (const t of marks) {
    s += `<line x1="${X(t)}" x2="${X(t)}" y1="${mg.t + ih}" y2="${mg.t + ih + 5}" stroke="#9aa3b5"/>`;
    s += `<text x="${X(t)}" y="${mg.t + ih + 20}" text-anchor="middle" class="tk">${dayLbl(t)}d</text>`;
  }
  if (!cross.never && cross.from != null && cross.to != null) {
    s += `<rect x="${X(cross.from)}" y="${mg.t}" width="${Math.max(0, X(cross.to) - X(cross.from))}" height="${ih}" fill="rgba(29,122,70,.08)"/>`;
    if (!cross.always) {
      s += `<line x1="${X(cross.from)}" x2="${X(cross.from)}" y1="${mg.t}" y2="${mg.t + ih}" stroke="${GREEN}" stroke-dasharray="4 4"/>`;
      const right = X(cross.from) < mg.l + iw * 0.72;
      s += `<text x="${X(cross.from) + (right ? 6 : -6)}" y="${mg.t + 14}" text-anchor="${right ? "start" : "end"}" class="bl">≤ alt APR from ${dayLbl(cross.from)}d</text>`;
    }
  }
  if (p.alt > 0 && p.alt <= y1) {
    s += `<line x1="${mg.l}" x2="${W - mg.r}" y1="${Y(p.alt)}" y2="${Y(p.alt)}" stroke="${GREEN}" stroke-width="2" stroke-dasharray="6 4"/>`;
    s += `<text x="${W - mg.r - 4}" y="${Y(p.alt) - 7}" text-anchor="end" class="bl" fill="${GREEN}">Alt APR ${trimPct(p.alt)}</text>`;
  }
  s += `<path d="${path}" fill="none" stroke="${BLUE}" stroke-width="3" stroke-linejoin="round"/>`;
  for (const r of rows) {
    const cx = X(r.t), cy = Y(r.apy);
    const tip = `${r.isLimit ? `Limit t → ${dayLbl(r.t)}d` : `Day ${dayLbl(r.t)} (${dh(r.t)}) · ${dh(r.remaining)} left`}: fee ${pct(r.claimFee, 2)} · ${pct(r.apy, 1)} APY (${pct(r.apr, 1)} APR)`;
    s += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.isLimit ? 4.5 : 3}" fill="${r.isLimit ? "#fff" : BLUE}" stroke="${BLUE}" stroke-width="${r.isLimit ? 2.5 : 1}"><title>${tip}</title></circle>`;
  }
  const anchors = [
    { x: p.tMin, y: startApy, lbl: `${pct(startApy, 1)}`, right: true, dy: -10 },
    { x: midT, y: midApy, lbl: `${pct(midApy, 1)}`, right: true, dy: -10 },
    { x: p.tMax, y: lim.apy, lbl: `${pct(lim.apy, 1)}`, right: false, dy: -10 },
  ];
  for (const a of anchors) {
    if (!Number.isFinite(a.y)) continue;
    s += `<circle cx="${X(a.x).toFixed(1)}" cy="${Y(a.y).toFixed(1)}" r="5" fill="#fff" stroke="${BLUE}" stroke-width="2.5"/>`;
    s += `<text x="${X(a.x) + (a.right ? 8 : -8)}" y="${Y(a.y) + a.dy}" text-anchor="${a.right ? "start" : "end"}" class="pl">${a.lbl}</text>`;
  }
  s += `</svg>`;
  el.innerHTML = s;
}

// Early exit: profit if claiming on each day (that day's claim fee + vault fee), breakeven day
function renderBreakeven(p, sel, tx, rr) {
  const T0 = dayLbl(p.tMin), T1 = dayLbl(p.tMax);
  const r0 = ret(p, p.d, p.tMin), r1 = ret(p, p.d, p.tMax);
  let be = NaN; // first day with return >= 0 (return rises with t since the fee only falls)
  if (r0 >= 0) be = p.tMin;
  else if (r1 >= 0) { let lo = p.tMin, hi = p.tMax; for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; ret(p, p.d, m) >= 0 ? (hi = m) : (lo = m); } be = hi; }
  const exitEl = $("pExitDay");
  exitEl.min = p.tMin; exitEl.max = p.tMax;
  let ex = exitTouched && Number.isFinite(p.exit) ? Math.min(p.tMax, Math.max(p.tMin, p.exit)) : sel.t;
  if (!exitTouched) exitEl.value = ex.toFixed(1);
  const rEx = ret(p, p.d, ex);
  const signCls = (v) => (v < 0 ? "neg" : "pos");
  const setCard = (id, r, t) => {
    $(id).textContent = apx(p.pos * r); $(id).classList.toggle("neg", r < 0); $(id).classList.toggle("pos", r >= 0);
    $(id + "Sub").textContent = `${pct(r)} return · ${pct(apy(r, t), 1)} APY eq. · cost ${pct(fee(p, t))}`;
  };
  $("beTitle").textContent = `Early exit & breakeven: ${apx(p.pos)} at a ${trimPct(p.d)} discount`;
  $("beIntro").textContent = `Need the liquidity before day ${T1}? You can claim any day from day ${T0}, paying that day's claim fee (on-chain curve, ${trimPct(p.maxFee)} → ${trimPct(p.minFee)}) plus the ${trimPct(p.u)} vault fee. Before day ${T0} the unlock cannot be claimed.`;
  if (r0 >= 0) { $("beDay").textContent = `Day ${T0}`; $("beDaySub").textContent = `Profitable from the first claim day: any exit from day ${T0} on is ≥ 0`; }
  else if (!Number.isFinite(be)) { $("beDay").textContent = "Never"; $("beDaySub").textContent = `Loss even on day ${T1}: the ${pct(fee(p, p.tMax))} minimum cost exceeds the ${trimPct(p.d)} discount`; }
  else { $("beDay").textContent = `Day ${be.toFixed(1)}`; $("beDaySub").textContent = `≈ ${hoursLbl(be)} after unlock; loss if you exit earlier, profit from then on`; }
  $("beDay").classList.toggle("neg", !Number.isFinite(be));
  $("beFirstLabel").textContent = `Exit at the earliest (day ${T0})`; setCard("beFirst", r0, p.tMin);
  $("beOptLabel").textContent = sel.r >= 0 ? `Exit on the optimal day (${sel.t.toFixed(1)})` : `Least-bad day (${sel.t.toFixed(1)}), still a loss`; setCard("beOpt", sel.r, sel.t);
  $("beFullLabel").textContent = `Wait the full cooldown (day ${T1})`; setCard("beFull", r1, p.tMax);
  $("exitOut").textContent = `day ${ex.toFixed(1)}`;
  $("exitRes").innerHTML = `Exit on day ${ex.toFixed(1)}: <span class="${signCls(rEx)}">${apx(p.pos * rEx)}</span> (${pct(rEx)} return, ${pct(apy(rEx, ex), 1)} APY eq.) · claim fee ${pct(claimFee(p, ex))} + ${trimPct(p.u)} vault fee`;

  const dayTicks = niceTicks(p.tMin, p.tMax, 6).filter((t) => t >= p.tMin && t <= p.tMax);
  const intDays = []; for (let t = Math.ceil(p.tMin); t <= Math.floor(p.tMax); t++) intDays.push(t);
  const beLbl = Number.isFinite(be) ? (r0 >= 0 ? `Profitable from day ${T0}` : `Breakeven day ${be.toFixed(1)}`) : `No breakeven by day ${T1}`;
  lineChart($("chartBreakeven"), {
    label: "Profit if exiting on each day", xs: tx, ys: rr, xDomain: [p.tMin, p.tMax], xTicks: dayTicks, includeZero: true, fillZero: true,
    xFmt: (v) => `${+v.toFixed(1)}d`, yFmt: (v) => pct(v, 2), rightFmt: (v) => num(v * p.pos).replace(".00", ""), height: 320,
    vmarks: [
      ...(Number.isFinite(be) && r0 < 0 ? [{ x: be, label: beLbl, color: "#1d7a46" }] : []),
      ...(Math.abs(ex - sel.t) > 0.05 ? [{ x: ex, label: `Your exit: day ${ex.toFixed(1)}`, color: BLUE, row: 1 }] : []),
    ],
    points: [
      ...intDays.map((t) => ({ x: t, y: ret(p, p.d, t) })),
      ...(Number.isFinite(be) && r0 < 0 ? [{ x: be, y: 0 }] : []),
      { x: sel.t, y: sel.r, big: true, label: `${sel.r >= 0 ? "Optimal" : "Best"} ${sel.t.toFixed(1)}d · ${apx(p.pos * sel.r)}`, below: true },
    ],
  });

  // Table: every claim day (first claim day and fee floor included even if fractional)
  const rows = [...new Set([p.tMin, ...intDays, p.tMax].map((t) => +t.toFixed(6)))].sort((a, b) => a - b);
  const near = (t) => rows.reduce((b, x) => (Math.abs(x - t) < Math.abs(b - t) ? x : b), rows[0]);
  const optRow = near(sel.t), exRow = near(ex), beRow = Number.isFinite(be) ? rows.find((t) => t >= be - 1e-9) : NaN;
  $("beRows").innerHTML = rows.map((t) => {
    const r = ret(p, p.d, t), tags = [];
    if (t === beRow) tags.push(`<span class="tag be">${r0 >= 0 ? "profit from here" : "first ≥ 0"}</span>`);
    if (t === optRow) tags.push(`<span class="tag">${sel.r >= 0 ? "optimal" : "best"}</span>`);
    if (t === exRow && exitTouched) tags.push(`<span class="tag sel">your exit</span>`);
    const name = t === p.tMin ? `Day ${dayLbl(t)} · first claim` : t === p.tMax ? `Day ${dayLbl(t)} · fee floor` : `Day ${dayLbl(t)}`;
    const cls = [r < 0 ? "loss" : "gain", t === optRow ? "opt" : "", t === exRow && exitTouched ? "sel" : ""].join(" ");
    return `<tr class="${cls}"><td>${name}${tags.join("")}</td><td>${pct(claimFee(p, t))}</td><td>${pct(fee(p, t))}</td><td class="v">${pct(r)}</td><td class="v">${num(p.pos * r)}</td><td class="v">${pct(apy(r, t), 1)}</td></tr>`;
  }).join("");
  $("beNote").textContent = `Indicative only, not a promised result. Profit = position × trade return, where trade return = (1 − cost on the exit day) / (1 − ${trimPct(p.d)}) − 1, the same formula as the rest of this section. Excludes gas, slippage and price impact on entry and exit, and assumes you buy and start the unlock on day 0.${Number.isFinite(be) && r0 < 0 ? ` Breakeven is shown to 0.1 day (≈ 2.4 h).` : ""}`;
}

function sync(fromRange) {
  if (fromRange) $("pDiscount").value = (+$("pDiscountRange").value).toFixed(2);
  else $("pDiscountRange").value = $("pDiscount").value;
  render();
}

// Live DEX discount (computed in app.js from the KyberSwap quote / DexScreener pool vs gross redemption value).
// It pre-fills the discount input and keeps following live refreshes until the user edits the discount manually.
let discountTouched = false;
const liveDiscount = () => (state.live ? state.live.discount : NaN);
// Full-precision live discount (the input shows it rounded to 0.01%) so the curves match the top panel exactly
function liveClamped() { const r = $("pDiscountRange"); return Math.min(+r.max / 100, Math.max(+r.min / 100, liveDiscount())); }
const liveFollow = () => !discountTouched && Number.isFinite(liveDiscount());
function applyLiveDiscount() {
  const d = liveDiscount(); if (!Number.isFinite(d)) return;
  const r = $("pDiscountRange"), lo = +r.min / 100, hi = +r.max / 100;
  const v = Math.min(hi, Math.max(lo, d));
  $("pDiscount").value = (v * 100).toFixed(2); $("pDiscountRange").value = (v * 100).toFixed(2);
  // keep the selected-discount marker inside the charts' range (auto range already follows it)
  if (!rangeTouched) { render(); return; }
  const dMin = parseFloat($("pDMin").value), dMax = parseFloat($("pDMax").value);
  if (v * 100 < dMin) $("pDMin").value = Math.max(0, Math.floor(v * 100 * 2) / 2 - 0.5).toFixed(1);
  if (v * 100 > dMax) $("pDMax").value = (Math.ceil(v * 100 * 2) / 2 + 0.5).toFixed(1);
  render();
}
document.querySelectorAll("#cpForm input").forEach((el) => el.addEventListener("input", () => {
  if (el.id === "pDiscount" || el.id === "pDiscountRange") discountTouched = true;
  if (el.id === "pDMin" || el.id === "pDMax") rangeTouched = true;
  if (el.id === "pPosition") posTouched = true;
  sync(el.id === "pDiscountRange");
}));
$("pExitDay").addEventListener("input", () => { exitTouched = true; render(); });
$("autoRange").addEventListener("click", () => { rangeTouched = false; render(); });
// Position size (apxUSD) mirrors the top panel's apxUSD input amount until edited here
function topPosition() {
  const amt = Number(String($("amountInput").value || "").replace(/,/g, ""));
  return Number.isFinite(amt) && amt > 0 ? amt : NaN;
}
function applyTopPosition(force) {
  const v = topPosition();
  $("topPos").textContent = Number.isFinite(v) ? apx(v).replace(".00", "") : "--";
  if ((force || !posTouched) && Number.isFinite(v)) { $("pPosition").value = String(+v.toFixed(6)); render(); }
}
for (const ev of ["input", "change", "keyup"]) $("amountInput").addEventListener(ev, () => applyTopPosition(false));
$("usePos").addEventListener("click", () => { posTouched = false; applyTopPosition(true); });
window.addEventListener("apyx:live", () => applyTopPosition(false));
$("useLive").addEventListener("click", () => { if (state.live) { discountTouched = false; applyLiveDiscount(); } });
$("useNative").addEventListener("click", () => { if (Number.isFinite(state.native)) { $("pAltApr").value = state.native.toFixed(2); render(); } });
$("buyStepToggle").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-step]");
  if (!btn) return;
  feeApyStep = parseFloat(btn.dataset.step) || 0.5;
  for (const b of $("buyStepToggle").querySelectorAll("button[data-step]")) b.setAttribute("aria-pressed", String(b === btn));
  render();
});
// Top-panel recommendation: live DEX discount + on-chain fee curve (not the editable form values)
function renderAdvice() {
  const box = $("advice"); if (!box || !chainP) return;
  const d = liveDiscount();
  if (!Number.isFinite(d)) return;
  const best = optimum(chainP, d);
  const profitable = best.r > 0;
  const atFull = best.t >= chainP.tMax - (chainP.tMax - chainP.tMin) / STEPS * 1.5;
  const atFirst = best.t <= chainP.tMin + (chainP.tMax - chainP.tMin) / STEPS * 1.5;
  box.classList.toggle("none", !profitable);
  const isSized = state.live && !state.live.isFallback;
  const chainTxt = state.live?.chainLabel ? ` · ${state.live.chainLabel}` : "";
  const sz = isSized && Number.isFinite(state.live.amount)
    ? ` · ${Math.round(state.live.amount).toLocaleString("en-US")} apxUSD` : "";
  $("adviceLabel").textContent = `At a ${pct(d)} discount${chainTxt}${sz}`;
  $("adviceDays").textContent = !profitable ? "No trade" : atFull ? `${+chainP.tMax.toFixed(1)} days` : days(best.t);
  $("adviceMove").textContent = !profitable
    ? "No profitable trade at this discount"
    : atFull ? `Best move: wait the full ${+chainP.tMax.toFixed(1)} days`
    : atFirst ? `Best move: claim on day ${+chainP.tMin.toFixed(1)} (first claim day)`
    : `Best move: claim on day ${best.t.toFixed(1)}`;
  $("adviceApy").textContent = profitable ? pct(best.apy, 1) : "--";
  $("adviceRet").textContent = `${pct(best.r)} over ${atFull ? +chainP.tMax.toFixed(1) : best.t.toFixed(1)} days`;
  $("adviceRet").classList.toggle("neg", best.r < 0);
  $("adviceNote").textContent = profitable
    ? `Claim fee on day ${atFull ? +chainP.tMax.toFixed(1) : best.t.toFixed(1)}: ${pct(claimFee(chainP, best.t))} + ${trimPct(chainP.u)} vault fee. Best DEX discount (${state.live?.chainLabel || "DEX"}) for the top input amount (price impact included). Maximizes annualized return; gas not included.`
    : `Even waiting the full ${+chainP.tMax.toFixed(1)} days, the ${trimPct(chainP.u)} vault fee${chainP.minFee > 0 ? " and claim fee" : ""} exceeds the discount.`;
}
function onLiveDiscount(detail) {
  state.live = detail;
  $("liveDiscount").textContent = `${pct(detail.discount)}${detail.shortLabel ? ` (${detail.shortLabel})` : ""}`;
  $("useLive").disabled = false;
  if (!discountTouched) applyLiveDiscount();
  renderAdvice();
}
window.addEventListener("apyx:discount", (e) => onLiveDiscount(e.detail));
window.addEventListener("apyx:live", (e) => {
  if (Number.isFinite(e.detail.nativeApy)) window.dispatchEvent(new CustomEvent("apyx:native", { detail: { nativeApy: e.detail.nativeApy } }));
});
window.addEventListener("apyx:native", (e) => { state.native = e.detail.nativeApy; $("liveNative").textContent = `${state.native.toFixed(2)}%`; $("useNative").disabled = false; });
let rz; window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(render, 120); });
applyChain(FALLBACK);
applyTopPosition(false);
render();
if (window.APYX_LIVE_DISCOUNT) onLiveDiscount(window.APYX_LIVE_DISCOUNT);
$("chainStatus").textContent = "Fee parameters: built-in values from 29 Oct 2026 (loading on-chain…)";
loadOnchain().then((v) => {
  applyChain(v); render(); renderAdvice();
  $("chainStatus").textContent = `Fee parameters read live from Ethereum: feeCurve() on UnlockReceipt, unlockingFee() on apyUSD. Edit any field to test other values.`;
  window.dispatchEvent(new CustomEvent("apyx:curve"));
}).catch(() => { $("chainStatus").textContent = "Couldn't reach a public RPC; using built-in values read on 29 Oct 2026."; });
