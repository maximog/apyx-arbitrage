// "Sell apyUSD" tab: cost of exiting apyUSD → apxUSD on a DEX now vs unlocking and claiming on day 3..20.
import { DEFAULT_CURVE, DEFAULT_VAULT_FEE, claimFee, unlockFeeCost, unlockCost, dexCost, priceImpact, schedule, optimalDay, breakevenReinvested, dexEquivalentCost, firstColTags, unlockVsDexReinvested, dexWithYield, apyFromSharePrice, feeImpliedApy, feeImpliedApr, feeImpliedLimit, feeImpliedSchedule, feeImpliedCrossing, pickBestSellChain } from "./sell-math.js";
import { fetchSolanaSellQuote } from "./solana.js";
import { fetchMonadSellQuote } from "./monad.js";

const $ = (id) => document.getElementById(id);
const APX = "0x98A878b1Cd98131B271883B390f68D2c90674665";
const APY_TOKEN = "0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A"; // apyUSD vault (ERC-4626 shares)
const RECEIPT = "0x9bf51F33955EC70f87C4b5C49441815589043237";
const RPCS = [
  "https://ethereum-rpc.publicnode.com/2376b275d18176b907569c0db67d2918a323d0b2a598dd1dee4fd49d2e4865ce",
  "https://eth.drpc.org",
  "https://ethereum-rpc.publicnode.com",
];
const KYBER_URL = "https://aggregator-api.kyberswap.com/ethereum/api/v1/routes";
const DEXSCREENER_URL = `https://api.dexscreener.com/latest/dex/tokens/${APY_TOKEN}`;
const QUOTE_TO = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const REFRESH_MS = 30_000, DEBOUNCE_MS = 400, CHAIN_TTL_MS = 60_000, APY_TTL_MS = 10 * 60_000;
const SPOT_SIZE = 100; // apyUSD used for the reference (spot) quote
const APY_WINDOW_S = 7 * 86400;
const UNLOCK_GAS = 370_000; // measured on-chain: vault unlock request ≈ 250k + receipt claim ≈ 110–120k
const NAVY = "#14213d", BLUE = "#2b4bb3", GRID = "#dfe3ec", MUTED = "#5b6475", RED = "#b4232c", GREEN = "#1d7a46";

const wad = (n) => "0x" + (BigInt(Math.round(n)) * 10n ** 18n).toString(16).padStart(64, "0");
const toUnits = (amount) => {
  const [i, f = ""] = String(amount).split(".");
  return (BigInt(i || "0") * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18) || "0")).toString();
};
const fromWad = (hex, i = 0) => Number(BigInt("0x" + hex.slice(2 + 64 * i, 2 + 64 * (i + 1)))) / 1e18;
const word = (hex, i) => BigInt("0x" + hex.slice(2 + 64 * i, 2 + 64 * (i + 1)));

// ---------- formatting ----------
const pct = (v, dg = 2) => (Number.isFinite(v) ? `${v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(dg)}%` : "--");
const num = (v, dg = 2) => (Number.isFinite(v) ? `${v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: dg, maximumFractionDigits: dg })}` : "--");
const usd = (v) => (Number.isFinite(v) ? `${v < 0 ? "−" : ""}$${num(Math.abs(v))}` : "--");
const dayStr = (t) => (Number.isFinite(t) ? `${+t.toFixed(1)}` : "--");
const time = (d) => d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// ---------- network ----------
async function rpc(method, params) {
  let last;
  for (const url of RPCS) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await res.json();
      if (j.result !== undefined && j.result !== null && j.result !== "0x") return j.result;
      last = new Error(j.error ? j.error.message : "empty result");
    } catch (e) { last = e; }
  }
  throw last || new Error("RPC failed");
}
const call = (to, data, block = "latest") => rpc("eth_call", [{ to, data }, block]);

let chainCache = null, apyCache = null;
async function loadChain() {
  if (chainCache && Date.now() - chainCache.at < CHAIN_TTL_MS) return chainCache;
  const [c2a, pr, uf, fc] = await Promise.all([
    call(APY_TOKEN, "0x07a2d13a" + wad(1).slice(2)), // convertToAssets(1e18): gross share price
    call(APY_TOKEN, "0x4cdad506" + wad(1).slice(2)), // previewRedeem(1e18): escrow per share (net of vault fee)
    call(APY_TOKEN, "0xceacd9d9"), // unlockingFee()
    call(RECEIPT, "0x856695ea").catch(() => null), // feeCurve()
  ]);
  const curve = fc ? { minFee: fromWad(fc, 0), maxFee: fromWad(fc, 1), tMin: Number(word(fc, 2)) / 86400, tMax: Number(word(fc, 3)) / 86400, k: fromWad(fc, 4) } : { ...DEFAULT_CURVE };
  chainCache = { at: Date.now(), gross: fromWad(c2a), net: fromWad(pr), u: fromWad(uf), curve, curveLive: !!fc };
  return chainCache;
}

async function loadApy() {
  if (apyCache && Date.now() - apyCache.at < APY_TTL_MS) return apyCache;
  const latestHex = await rpc("eth_blockNumber", []);
  const latest = parseInt(latestHex, 16);
  const block = async (n) => parseInt((await rpc("eth_getBlockByNumber", ["0x" + n.toString(16), false])).timestamp, 16);
  const price = (n) => call(APY_TOKEN, "0x07a2d13a" + wad(1).slice(2), "0x" + n.toString(16)).then((h) => fromWad(h));
  const tNow = await block(latest), pNow = await price(latest);
  for (const win of [APY_WINDOW_S, 86400]) {
    try {
      const past = latest - Math.round(win / 12);
      const [tThen, pThen] = await Promise.all([block(past), price(past)]);
      const apy = apyFromSharePrice(pNow, pThen, tNow - tThen);
      if (Number.isFinite(apy) && apy > -0.5 && apy < 5) {
        apyCache = { at: Date.now(), apy, label: win >= APY_WINDOW_S ? "7d" : "24h", source: `on-chain share price, ${win >= APY_WINDOW_S ? "7d" : "24h"}` };
        return apyCache;
      }
    } catch {}
  }
  throw new Error("APY unavailable");
}

async function kyberQuote(amount) {
  const url = new URL(KYBER_URL);
  url.searchParams.set("tokenIn", APY_TOKEN);
  url.searchParams.set("tokenOut", APX);
  url.searchParams.set("amountIn", toUnits(amount));
  url.searchParams.set("to", QUOTE_TO);
  const res = await fetch(url, { headers: { accept: "application/json", "x-client-id": "apyx-static-arb" } });
  if (!res.ok) throw new Error(`KyberSwap ${res.status}`);
  const s = (await res.json())?.data?.routeSummary;
  if (!s?.amountOut) throw new Error("KyberSwap: no route");
  const out = Number(BigInt(s.amountOut)) / 1e18;
  const gasUsd = Number(s.gasUsd), gas = Number(s.gas), gasPrice = Number(s.gasPrice);
  const ethUsd = gas > 0 && gasPrice > 0 ? gasUsd / ((gas * gasPrice) / 1e18) : NaN;
  return { out, price: out / amount, gasUsd, gasPrice, ethUsd };
}

async function dexScreenerSpot() {
  const res = await fetch(DEXSCREENER_URL, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`DexScreener ${res.status}`);
  const pairs = ((await res.json()).pairs || []).filter((p) => p.chainId === "ethereum" && p.baseToken?.address?.toLowerCase() === APY_TOKEN.toLowerCase() && p.quoteToken?.address?.toLowerCase() === APX.toLowerCase());
  pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
  const p = pairs[0];
  const price = p ? Number(p.priceNative) : NaN;
  if (!Number.isFinite(price) || price <= 0) throw new Error("DexScreener: no apyUSD/apxUSD pair");
  return { price, dex: p.dexId, liq: p.liquidity?.usd };
}

async function loadEthereumDex(amount) {
  try {
    const [size, spot] = await Promise.all([kyberQuote(amount), amount > SPOT_SIZE ? kyberQuote(SPOT_SIZE) : null]);
    const ref = spot || size;
    return {
      chain: "ethereum",
      chainLabel: "Ethereum",
      shortLabel: "ETH",
      source: "KyberSwap",
      out: size.out,
      price: size.price,
      spot: ref.price,
      spotNote: `KyberSwap ${Math.min(amount, SPOT_SIZE)} apyUSD quote`,
      impact: priceImpact(size.price, ref.price),
      gasUsd: size.gasUsd,
      gasPrice: size.gasPrice,
      ethUsd: size.ethUsd,
      gasNote: "KyberSwap estimate",
      isFallback: false,
    };
  } catch (e) {
    const s = await dexScreenerSpot();
    return {
      chain: "ethereum",
      chainLabel: "Ethereum",
      shortLabel: "ETH",
      source: `DexScreener (${s.dex})`,
      out: amount * s.price,
      price: s.price,
      spot: s.price,
      spotNote: "DexScreener pool price",
      impact: NaN,
      gasUsd: NaN,
      gasNote: "n/a",
      fallback: e.message,
      isFallback: true,
    };
  }
}

async function loadDex(amount) {
  const [ethR, solR, monR] = await Promise.allSettled([
    loadEthereumDex(amount),
    fetchSolanaSellQuote(amount, SPOT_SIZE),
    fetchMonadSellQuote(amount, SPOT_SIZE),
  ]);
  const eth = ethR.status === "fulfilled" ? ethR.value : null;
  const sol = solR.status === "fulfilled" ? solR.value : null;
  const mon = monR.status === "fulfilled" ? monR.value : null;
  const picked = pickBestSellChain([eth, sol, mon]);
  if (!picked) {
    const msgs = [ethR, solR, monR]
      .filter((r) => r.status === "rejected")
      .map((r) => r.reason?.message || String(r.reason));
    throw new Error(msgs.join(" · ") || "DEX quotes unavailable");
  }
  return {
    ...picked.best,
    chains: { ethereum: eth, solana: sol, monad: mon },
    ethGasPrice: eth?.gasPrice ?? NaN,
    ethUsd: eth?.ethUsd ?? NaN,
  };
}

// ---------- state ----------
const state = { amount: 10000, chain: null, apy: null, dex: null, updated: null, error: null, dexTouched: false, apyTouched: false, oppTouched: false, feeApyStep: 0.5 };
let reqId = 0, loading = false, started = false;

function readAmount() {
  const v = Number(String($("sellAmount").value || "").replace(/,/g, ""));
  return Number.isFinite(v) && v > 0 ? v : NaN;
}

async function refresh() {
  const amount = readAmount();
  if (!Number.isFinite(amount)) { $("sDexDetail").textContent = "Enter a valid apyUSD amount."; return; }
  const id = ++reqId;
  loading = true; $("sellPanel").classList.add("updating"); $("sellButton").disabled = true;
  try {
    const [chain, apy, dex] = await Promise.allSettled([loadChain(), loadApy(), loadDex(amount)]);
    if (id !== reqId) return;
    if (chain.status === "fulfilled") state.chain = chain.value;
    if (apy.status === "fulfilled") state.apy = apy.value;
    if (dex.status === "fulfilled") { state.dex = { ...dex.value, amount }; state.updated = new Date(); }
    state.error = [chain, apy, dex].filter((r) => r.status === "rejected").map((r) => r.reason?.message || String(r.reason)).join(" · ") || null;
    state.amount = amount;
  } finally {
    if (id === reqId) { loading = false; $("sellPanel").classList.remove("updating"); $("sellButton").disabled = false; render(); }
  }
}

// ---------- model ----------
function model() {
  const ch = state.chain;
  const curve = ch ? ch.curve : DEFAULT_CURVE;
  const u = ch ? ch.u : DEFAULT_VAULT_FEE;
  const amount = Number.isFinite(readAmount()) ? readAmount() : state.amount;
  const gross = ch ? ch.gross : NaN;
  const value = amount * gross; // gross redemption value in apxUSD
  const d = state.dex && state.dex.amount === amount ? state.dex : null;
  const liveDex = d && Number.isFinite(gross) ? dexCost(d.out, amount, gross) : NaN;
  const liveApy = state.apy ? state.apy.apy : NaN;
  const inDex = parseFloat($("sDexInput").value), inApy = parseFloat($("sApyInput").value), inOpp = parseFloat($("sOppInput").value);
  const dexBase = state.dexTouched && Number.isFinite(inDex) ? inDex / 100 : liveDex;
  const apy = state.apyTouched && Number.isFinite(inApy) ? inApy / 100 : liveApy;
  const gasOn = $("sGasToggle").checked;
  const dexGas = d && Number.isFinite(d.gasUsd) ? d.gasUsd : NaN;
  const unlockGas = d && Number.isFinite(d.ethGasPrice) && Number.isFinite(d.ethUsd) ? (UNLOCK_GAS * d.ethGasPrice / 1e18) * d.ethUsd : NaN;
  const gasDex = gasOn && Number.isFinite(dexGas) && value > 0 ? dexGas / value : 0;
  const gasUnlock = gasOn && Number.isFinite(unlockGas) && value > 0 ? unlockGas / value : 0;
  const dex = Number.isFinite(dexBase) ? dexBase + gasDex : NaN;
  const apyEff = Number.isFinite(apy) ? apy : 0;
  // Opportunity-cost yield on the DEX proceeds: follows the apyUSD APY (live or manual) until edited.
  const oppManual = state.oppTouched && Number.isFinite(inOpp);
  const opp = oppManual ? inOpp / 100 : apy;
  const oppEff = Number.isFinite(opp) ? opp : 0;
  const cost = (t) => unlockCost(curve, u, apyEff, t) + gasUnlock;
  const rows = schedule(curve, u, apyEff, dex - gasUnlock, value).map((r) => ({
    ...r, total: r.total + gasUnlock, costApx: value * (r.total + gasUnlock),
    // "If I sell on the DEX now": proceeds (net of swap gas when ticked) earning the opportunity-cost yield until day t.
    dexYield: Number.isFinite(dex) ? dexWithYield(value * (1 - dex), oppEff, r.t) : NaN,
    netUnlock: r.received - value * gasUnlock,
    deltaReinv: Number.isFinite(dex) ? value * unlockVsDexReinvested(curve, u, oppEff, dex, r.t, gasUnlock) : NaN,
  }));
  const opt = optimalDay(curve, u, apyEff);
  // Single breakeven ("unlock ahead"): unlock received ≥ DEX proceeds × (1 + opportunity yield)^(t/365).
  const beR = breakevenReinvested(curve, u, oppEff, dex, gasUnlock);
  const dexEq = (t) => dexEquivalentCost(apyEff, oppEff, dex, t);
  return { beR, opp, oppEff, oppManual, curve, u, amount, gross, value, d, liveDex, liveApy, dexBase, dex, apy, apyEff, gasOn, dexGas, unlockGas, gasUnlock, cost, rows, opt, dexEq };
}

// ---------- render ----------
function setHint(id, live) { const h = $(id); h.textContent = live ? "live" : "manual"; h.classList.toggle("off", !live); }

function renderSellChainCard(entry, bestEntry, amount, gross, cardId, badgeId, discId, priceId, subId) {
  const card = $(cardId), badge = $(badgeId), discEl = $(discId), priceEl = $(priceId), subEl = $(subId);
  if (!entry) {
    card.classList.remove("best");
    card.classList.add("unavailable");
    badge.className = "chain-badge err";
    badge.textContent = "Unavailable";
    discEl.textContent = "--";
    discEl.classList.remove("positive", "negative");
    priceEl.textContent = "--";
    subEl.textContent = "Quote unavailable";
    return;
  }

  const isBest = bestEntry && entry.chain === bestEntry.chain;
  const entryCost = Number.isFinite(gross) ? dexCost(entry.out, amount, gross) : NaN;
  const bestCost = bestEntry && Number.isFinite(gross) ? dexCost(bestEntry.out, amount, gross) : NaN;
  const lowLiq = !isBest && Number.isFinite(entryCost) && entryCost > 0.5;
  card.classList.toggle("best", Boolean(isBest));
  card.classList.remove("unavailable");

  if (isBest) {
    badge.className = "chain-badge best";
    badge.textContent = entry.isFallback ? "Best · Spot" : "Best";
  } else if (entry.isFallback && !bestEntry?.isFallback) {
    badge.className = "chain-badge spot";
    badge.textContent = "Spot";
  } else if (lowLiq) {
    badge.className = "chain-badge err";
    badge.textContent = "Low liq";
  } else if (Number.isFinite(entryCost) && Number.isFinite(bestCost)) {
    const diffPts = (entryCost - bestCost) * 100;
    badge.className = "chain-badge diff";
    badge.textContent = `${diffPts >= 0 ? "+" : "−"}${Math.abs(diffPts).toFixed(2)}%`;
  } else {
    badge.className = "chain-badge";
    badge.textContent = "--";
  }

  discEl.textContent = lowLiq ? pct(entryCost, 1) : pct(entryCost, 3);
  discEl.title = Number.isFinite(entryCost) ? pct(entryCost, 3) : "";
  discEl.classList.toggle("positive", Number.isFinite(entryCost) && entryCost <= 0);
  discEl.classList.toggle("negative", Number.isFinite(entryCost) && entryCost > 0);
  priceEl.textContent = `${entry.price.toFixed(5)} apxUSD/apyUSD`;
  subEl.textContent = `${num(entry.out)} apxUSD · ${entry.source}`;
  subEl.title = subEl.textContent;
}

function render() {
  const m = model();
  const ch = state.chain, d = m.d;
  $("sellValue").textContent = Number.isFinite(m.value) ? `≈ ${num(m.value, 0)} apxUSD` : "--";

  // live / manual inputs
  if (!state.dexTouched) $("sDexInput").value = Number.isFinite(m.liveDex) ? (m.liveDex * 100).toFixed(3) : "";
  if (!state.apyTouched) $("sApyInput").value = Number.isFinite(m.liveApy) ? (m.liveApy * 100).toFixed(2) : "";
  if (!state.oppTouched) $("sOppInput").value = Number.isFinite(m.apy) ? (m.apy * 100).toFixed(2) : "";
  setHint("sDexHint", !state.dexTouched); setHint("sApyHint", !state.apyTouched);
  $("sOppHint").textContent = m.oppManual ? "manual" : "= apyUSD APY"; $("sOppHint").classList.toggle("off", m.oppManual);
  $("sOppInput").placeholder = Number.isFinite(m.apy) ? `${(m.apy * 100).toFixed(2)} (apyUSD APY)` : "--";
  $("sUseOpp").disabled = !state.oppTouched || !Number.isFinite(m.apy); $("sOppLive").textContent = Number.isFinite(m.apy) ? pct(m.apy) : "--";
  $("sDyHead").title = `apxUSD received on the DEX now, left earning the opportunity-cost yield (${Number.isFinite(m.opp) ? pct(m.opp) : "--"}${m.oppManual ? ", manual" : ", = apyUSD APY"}; same compounding as lost yield) until that day`;
  $("sLyHead").title = `Yield the escrow gives up vs holding apyUSD, at the apyUSD APY (${Number.isFinite(m.apy) ? pct(m.apy) : "--"})`;
  $("sLiveDex").textContent = Number.isFinite(m.liveDex) && d ? `${pct(m.liveDex, 3)} (${d.shortLabel})` : pct(m.liveDex, 3); $("sUseDex").disabled = !Number.isFinite(m.liveDex);
  $("sLiveApy").textContent = Number.isFinite(m.liveApy) ? `${pct(m.liveApy)} (${state.apy.label})` : "--"; $("sUseApy").disabled = !Number.isFinite(m.liveApy);
  const swapGasTxt = Number.isFinite(m.dexGas) ? (m.dexGas < 0.01 ? "~$0" : usd(m.dexGas)) : "n/a";
  $("sGasHint").textContent = Number.isFinite(m.dexGas) || Number.isFinite(m.unlockGas) ? `swap ${swapGasTxt} · unlock ${usd(m.unlockGas)}` : "n/a";
  $("sGasHint").classList.toggle("off", !m.gasOn);

  // DEX hero
  const hero = $("sellHero");
  hero.classList.toggle("error", !d && !!state.error);
  $("sDexCost").textContent = pct(m.liveDex, 3);
  if (d && ch) {
    $("sellBestChain").hidden = !d.chainLabel;
    $("sellBestChain").textContent = d.chainLabel ? `Best: ${d.chainLabel}` : "";
    $("sellChainCompare").hidden = false;
    renderSellChainCard(d.chains?.ethereum || null, d, m.amount, m.gross, "sellChainEth", "sellEthBadge", "sellEthDisc", "sellEthPrice", "sellEthSub");
    renderSellChainCard(d.chains?.solana || null, d, m.amount, m.gross, "sellChainSol", "sellSolBadge", "sellSolDisc", "sellSolPrice", "sellSolSub");
    renderSellChainCard(d.chains?.monad || null, d, m.amount, m.gross, "sellChainMon", "sellMonBadge", "sellMonDisc", "sellMonPrice", "sellMonSub");
    $("sDexRows").hidden = false;
    $("sDexDetail").textContent = `Selling ${num(m.amount)} apyUSD on ${d.chainLabel} DEX loses ${num(m.value - d.out)} apxUSD vs the gross redemption value.` + (d.fallback ? ` Aggregator quote unavailable (${d.fallback}); spot price, no price impact.` : "");
    $("sOut").textContent = num(d.out); $("sGross").textContent = num(m.value);
    $("sPx").textContent = d.price.toFixed(6); $("sSpot").textContent = d.spot.toFixed(6); $("sSpotNote").textContent = d.spotNote;
    $("sSpotDisc").textContent = pct(1 - d.spot / m.gross, 3); $("sImpact").textContent = Number.isFinite(d.impact) ? pct(d.impact, 3) : "n/a";
    $("sRate").textContent = m.gross.toFixed(6);
    $("sGas").textContent = Number.isFinite(d.gasUsd) ? (d.gasUsd < 0.01 ? "~$0.00" : usd(d.gasUsd)) : "n/a";
    $("sGasNote").textContent = d.gasNote || "KyberSwap estimate";
    $("sSource").textContent = d.chainLabel ? `${d.chainLabel} · ${d.source}` : d.source; $("sUpdated").textContent = state.updated ? time(state.updated) : "--";
  } else if (state.error && !loading) {
    $("sDexDetail").textContent = `Live data unavailable: ${state.error}`;
  }

  // chain status
  const c = m.curve;
  $("sChainStatus").textContent = ch
    ? `On-chain: share price ${ch.gross.toFixed(6)} apxUSD (previewRedeem ${ch.net.toFixed(6)} net of the ${pct(ch.u, 2)} vault fee) · claim fee ${pct(c.maxFee)} → ${pct(c.minFee)} between day ${dayStr(c.tMin)} and ${dayStr(c.tMax)}, k = ${+c.k.toFixed(3)}${ch.curveLive ? "" : " (fallback curve)"} · APY ${state.apy ? `${pct(state.apy.apy)} (${state.apy.source})` : "loading…"}`
    : (state.error ? `On-chain data unavailable (${state.error}); using fallback fee curve.` : "On-chain data: loading…");
  $("sFeeTag").textContent = `UNLOCK ${dayStr(c.tMin)}–${dayStr(c.tMax)} DAYS`;

  const ready = Number.isFinite(m.value);
  const V = (x) => (ready ? m.value * x : NaN);
  const first = m.rows[0], optRow = m.rows.find((r) => r.t === m.opt.day) || m.rows.at(-1);
  // cards
  const dexChainTag = !state.dexTouched && d?.chainLabel ? ` (${d.chainLabel})` : "";
  $("cDex").textContent = pct(m.dex); $("cDex").className = "neg";
  $("cDexSub").textContent = ready && Number.isFinite(m.dex) ? `${usd(V(m.dex))} · receive now${dexChainTag}` : "--";
  $("cOptLabel").textContent = `Unlock, optimal day (${optRow ? optRow.t : "--"})`;
  $("cOpt").textContent = optRow ? pct(optRow.total) : "--";
  $("cOptSub").textContent = optRow && ready ? `${usd(optRow.costApx)} · fees ${pct(optRow.fee)} + yield ${pct(optRow.lostYield)}` : "--";
  document.querySelector("#cFirst").previousElementSibling.textContent = `Unlock, earliest claim (day ${first ? first.t : "--"})`;
  $("cFirst").textContent = first ? pct(first.total) : "--";
  $("cFirstSub").textContent = first && ready ? `${usd(first.costApx)} · fees ${pct(first.fee)} + yield ${pct(first.lostYield)}` : "--";
  const be = m.beR, oppTxt = `${Number.isFinite(m.opp) ? pct(m.opp) : "--"} opportunity yield${m.oppManual ? "" : " (= apyUSD APY)"}`;
  $("cBe").textContent = !Number.isFinite(m.dex) ? "--" : be.never ? "never" : be.always ? `day ${dayStr(c.tMin)}` : `day ${dayStr(be.from)}`;
  $("cBeSub").textContent = !Number.isFinite(m.dex) ? "--" : (be.never ? "DEX + yield ends with more on every claim day"
    : be.always ? "Unlock ends with more on every claim day"
    : `Unlock ahead from claim day ${be.firstDay}${be.to < c.tMax - 1e-6 ? ` to day ${dayStr(be.to)}` : " onward"}`) + ` · vs DEX proceeds at ${oppTxt}`;
  $("cBe").parentElement.title = "First claim day on which the unlock receives at least what the DEX proceeds would be worth by then, compounding at the Opportunity yield. Uses the DEX discount, the Opportunity yield and gas (if ticked); the apyUSD APY does not enter.";

  // recommendation
  const dexWins = Number.isFinite(m.dex) && optRow && m.dex <= optRow.total;
  const dexTitle = !state.dexTouched && d?.chainLabel ? `DEX · ${d.chainLabel}` : "DEX now";
  const dexRecLabel = !state.dexTouched && d?.chainLabel ? `Sell on DEX (${d.chainLabel})` : "Sell on DEX";
  $("sBest").textContent = !Number.isFinite(m.dex) || !optRow ? "--" : dexWins ? dexTitle : `Unlock day ${optRow.t}`;
  $("sBest").classList.toggle("dex", !!dexWins);
  $("sBestSub").textContent = !Number.isFinite(m.dex) || !optRow ? "--" : dexWins ? `costs ${pct(m.dex)} · ${usd(V(m.dex))}` : `costs ${pct(optRow.total)} · ${usd(optRow.costApx)}`;
  $("sRec").textContent = Number.isFinite(m.dex) && optRow && ready
    ? `${dexRecLabel}: ${pct(m.dex)} (${usd(V(m.dex))}) vs Unlock day ${optRow.t}: ${pct(optRow.total)} (${usd(optRow.costApx)})`
    : (state.error && !loading ? `Live data unavailable: ${state.error}` : "Loading live DEX quote and on-chain data…");
  $("sBe").textContent = $("cBe").textContent;
  $("sOpt").textContent = optRow ? `day ${optRow.t}` : "--";
  $("sSave").textContent = Number.isFinite(m.dex) && optRow && ready ? `${pct(Math.abs(m.dex - optRow.total))} · ${usd(Math.abs(V(m.dex) - optRow.costApx))}` : "--";
  $("sRecNote").textContent = `Costs vs the gross redemption value (apyUSD × share price). Unlock = ${pct(m.u)} vault fee + claim fee + yield lost at ${Number.isFinite(m.apy) ? pct(m.apy) : "--"} apyUSD APY${state.apyTouched ? " (manual)" : ""}; DEX + yield at ${Number.isFinite(m.opp) ? pct(m.opp) : "--"} opportunity yield${m.oppManual ? " (manual)" : ""}${state.dexTouched ? "; DEX discount is manual" : ""}${m.gasOn ? "; gas included" : "; gas excluded"}. apxUSD ≈ $1.`;

  renderTable(m);
  renderChart(m);
  renderFeeApy(m);
}


function renderTable(m) {
  const beR = m.beR, V = m.value;
  $("sRows").innerHTML = m.rows.map((r) => {
    const tags = firstColTags(r.t, m.opt.day, beR.firstDay).map((g) => `<span class="${g.cls}">${g.text}</span>`).join("");
    const d = r.deltaReinv;
    const cls = Number.isFinite(d) ? (d >= 0 ? "gain" : "loss") : "";
    const dexCell = Number.isFinite(r.dexYield) ? `${num(r.dexYield)}<small>+${num(r.dexYield - V * (1 - m.dex))} yield</small>` : "--";
    const vsCell = Number.isFinite(d) ? `${d >= 0 ? "+" : "−"}${num(Math.abs(d))}<small>${d >= 0 ? "+" : "−"}${pct(Math.abs(d / V), 3)}</small>` : "--";
    return `<tr class="${cls}${r.t === m.opt.day ? " opt" : ""}${beR.firstDay === r.t ? " be-row" : ""}"><td>Day ${r.t}${tags}</td><td>${pct(r.claimFee, 3)}</td><td>${pct(r.fee, 3)}</td><td>${pct(r.lostYield, 3)}</td><td>${pct(r.total, 3)}</td><td>${num(r.costApx)}</td><td>${num(r.netUnlock)}</td><td class="dy">${dexCell}</td><td class="v">${vsCell}</td></tr>`;
  }).join("");
  $("sReinvNote").textContent = Number.isFinite(m.dex) && Number.isFinite(V)
    ? `Breakeven (unlock ahead): ${beR.never ? "never" : `day ${dayStr(beR.always ? m.curve.tMin : beR.from)}`}${beR.firstDay ? `, first claim day ${beR.firstDay}` : ""}, with the DEX proceeds earning ${Number.isFinite(m.opp) ? pct(m.opp) : "--"}.`
    : "";
}

function niceTicks(lo, hi, n = 5) {
  const span = hi - lo || 1, raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => span / s <= n) || 10 * mag;
  const out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(12));
  return out;
}

function renderChart(m) {
  const el = $("sChart");
  if (!el || el.offsetParent === null) return; // hidden tab: re-rendered on activation
  const W = el.clientWidth || 880, H = W < 520 ? 260 : 320;
  const mg = { l: 54, r: Number.isFinite(m.value) ? (W < 520 ? 62 : 80) : 20, t: 24, b: 34 };
  const iw = W - mg.l - mg.r, ih = H - mg.t - mg.b, c = m.curve;
  const xs = []; for (let t = c.tMin; t <= c.tMax + 1e-9; t += (c.tMax - c.tMin) / 300) xs.push(t);
  const tot = xs.map((t) => m.cost(t)), feeOnly = xs.map((t) => unlockFeeCost(c, m.u, t) + m.gasUnlock);
  const dexLine = Number.isFinite(m.dex) ? xs.map((t) => m.dexEq(t)) : null;
  const all = [...tot, ...feeOnly, 0]; if (dexLine) all.push(...dexLine);
  let y0 = Math.min(...all), y1 = Math.max(...all); const pad = (y1 - y0) * 0.1 || 0.001; y1 += pad; y0 = Math.max(y0 - pad, Math.min(0, y0));
  const yt = niceTicks(y0, y1, 6); y0 = Math.min(y0, yt[0]); y1 = Math.max(y1, yt.at(-1));
  const X = (x) => mg.l + ((x - c.tMin) / (c.tMax - c.tMin)) * iw, Y = (y) => mg.t + (1 - (y - y0) / (y1 - y0)) * ih;
  const path = (ys) => xs.map((x, i) => `${i ? "L" : "M"}${X(x).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join("");
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Exit cost by claim day">`;
  for (const v of yt) {
    s += `<line x1="${mg.l}" x2="${W - mg.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="${GRID}"/><text x="${mg.l - 8}" y="${Y(v) + 4}" text-anchor="end" class="tk">${+(v * 100).toFixed(2)}%</text>`;
    if (Number.isFinite(m.value)) s += `<text x="${W - mg.r + 8}" y="${Y(v) + 4}" class="tk">$${Math.round(v * m.value).toLocaleString("en-US")}</text>`;
  }
  s += `<line x1="${mg.l}" x2="${W - mg.r}" y1="${mg.t + ih}" y2="${mg.t + ih}" stroke="#9aa3b5"/>`;
  const step = W < 520 ? 3 : 1;
  for (let t = Math.ceil(c.tMin); t <= c.tMax; t += 1) {
    s += `<line x1="${X(t)}" x2="${X(t)}" y1="${mg.t + ih}" y2="${mg.t + ih + 4}" stroke="#9aa3b5"/>`;
    if ((t - Math.ceil(c.tMin)) % step === 0 || t === Math.floor(c.tMax)) s += `<text x="${X(t)}" y="${mg.t + ih + 19}" text-anchor="middle" class="tk">${t}</text>`;
  }
  if (Number.isFinite(m.dex)) {
    const be = m.beR;
    if (!be.never) s += `<rect x="${X(be.from)}" y="${mg.t}" width="${Math.max(0, X(be.to) - X(be.from))}" height="${ih}" fill="rgba(29,122,70,.08)"/>`;
    // DEX threshold in cost terms (dexEquivalentCost): crosses the unlock-total curve exactly at the unlock-ahead day.
    s += `<path d="${path(dexLine)}" fill="none" stroke="${RED}" stroke-width="2.5" stroke-dasharray="7 5"/>`;
    s += `<text x="${W - mg.r - 6}" y="${Y(dexLine.at(-1)) - 8}" text-anchor="end" class="bl" fill="${RED}">DEX + yield (now ${pct(m.dex)})</text>`;
    if (!be.never && !be.always) {
      s += `<line x1="${X(be.from)}" x2="${X(be.from)}" y1="${mg.t}" y2="${mg.t + ih}" stroke="#1d7a46" stroke-dasharray="4 4"/>`;
      s += `<text x="${X(be.from) + 6}" y="${mg.t + 12}" class="bl">unlock ahead day ${dayStr(be.from)}</text>`;
    }
  }
  s += `<path d="${path(feeOnly)}" fill="none" stroke="${NAVY}" stroke-width="1.5" stroke-dasharray="3 4" opacity=".7"/>`;
  s += `<path d="${path(tot)}" fill="none" stroke="${BLUE}" stroke-width="3" stroke-linejoin="round"/>`;
  const o = m.opt, oy = m.cost(o.day ?? o.t);
  s += `<circle cx="${X(o.day ?? o.t)}" cy="${Y(oy)}" r="6" fill="#fff" stroke="${BLUE}" stroke-width="3"/>`;
  const right = X(o.day ?? o.t) < mg.l + iw * 0.7;
  s += `<text x="${X(o.day ?? o.t) + (right ? 10 : -10)}" y="${Y(oy) + 22}" text-anchor="${right ? "start" : "end"}" class="pl">optimal day ${o.day ?? dayStr(o.t)} · ${pct(oy)}</text>`;
  s += `</svg>`;
  el.innerHTML = s;
}

function dh(t) {
  let d = Math.floor(t + 1e-9), h = Math.round((t - d) * 24);
  if (h === 24) { d += 1; h = 0; }
  return h === 0 ? `${d}d` : `${d}d ${h}h`;
}

function renderFeeApy(m) {
  const c = m.curve;
  const escrow = Number.isFinite(m.value) ? m.value / (1 + m.u) : NaN;
  const rows = feeImpliedSchedule(c, state.feeApyStep, escrow);
  const lim = feeImpliedLimit(c);
  const startApy = feeImpliedApy(c, c.tMin), startApr = feeImpliedApr(c, c.tMin);
  const hasOpp = Number.isFinite(m.opp);
  const opp = m.oppEff;
  const cross = hasOpp ? feeImpliedCrossing(c, opp) : { never: true, always: false, from: null, to: null };

  $("sFaStartLbl").textContent = `Earliest claim (day ${dayStr(c.tMin)})`;
  $("sFaStart").textContent = Number.isFinite(startApy) ? `${pct(startApy, 1)} APY` : "--";
  $("sFaStartSub").textContent = `Fee ${pct(c.maxFee)} · ${dh(c.tMax - c.tMin)} left · ${pct(startApr, 1)} APR`;
  $("sFaFloorLbl").textContent = `Approaching floor (day ${dayStr(c.tMax)})`;
  $("sFaFloor").textContent = Number.isFinite(lim.apy) ? `${pct(lim.apy, 1)} APY` : "--";
  $("sFaFloorSub").textContent = `Limit as t → ${dayStr(c.tMax)}d · ${pct(lim.apr, 1)} APR`;

  if (!hasOpp) {
    $("sFaOpp").textContent = "--";
    $("sFaOppSub").textContent = "Loading Opportunity yield…";
  } else if (cross.never) {
    $("sFaOpp").textContent = `Wait to day ${dayStr(c.tMax)}`;
    $("sFaOppSub").textContent = `Every claim day costs ≥ ${pct(lim.apy, 1)} APY vs ${pct(opp, 1)} opp. yield`;
  } else if (cross.always) {
    $("sFaOpp").textContent = `Claim on day ${dayStr(c.tMin)}`;
    $("sFaOppSub").textContent = `Opp. yield (${pct(opp, 1)}) beats fee on every claim day`;
  } else {
    $("sFaOpp").textContent = `Claim from day ${dayStr(cross.from)}`;
    $("sFaOppSub").textContent = `Fee cost drops below ${pct(opp, 1)} opp. yield${cross.to < c.tMax - 1e-6 ? ` until day ${dayStr(cross.to)}` : ""}`;
  }

  const stepTxt = state.feeApyStep === 0.5 ? "12h" : "24h";
  $("sFeeApyAxis").innerHTML = `Claim day after unlock · markers every ${stepTxt} · <span class="lg lg-b">implied APY</span>${hasOpp ? ` <span class="lg lg-opp">opportunity yield (${pct(opp, 1)})</span>` : ""}`;

  $("sFeeApyRows").innerHTML = rows.map((r) => {
    const dayCell = r.isLimit
      ? `Day ${dayStr(r.t)} <small>limit t → ${dayStr(r.t)}⁻</small><span class="tag">floor</span>`
      : `Day ${dayStr(r.t)} <small>${dh(r.t)}</small>`;
    const remCell = r.isLimit ? "→ 0h" : dh(r.remaining);
    const apxCell = Number.isFinite(r.feeSavedApx) ? num(r.feeSavedApx) : "--";
    let vsCell = "--", cls = r.isLimit ? "lim-row" : "";
    if (hasOpp && Number.isFinite(r.apy)) {
      const diff = r.apy - opp;
      const wait = diff > 1e-6;
      cls = `${cls} ${wait ? "loss" : "gain"}`.trim();
      vsCell = `${wait ? "+" : "−"}${pct(Math.abs(diff), 1)}<small>${wait ? "costlier · wait" : "cheaper · claim"}</small>`;
    }
    return `<tr class="${cls}"><td>${dayCell}</td><td>${remCell}</td><td>${pct(r.claimFee, 3)}</td><td>${apxCell}</td><td class="apy-strong">${pct(r.apy, 1)}</td><td>${pct(r.apr, 1)}</td><td class="v">${vsCell}</td></tr>`;
  }).join("");

  const el = $("sFeeApyChart");
  if (!el || el.offsetParent === null) return;
  const W = el.clientWidth || 880, H = W < 520 ? 250 : 300;
  const mg = { l: 54, r: 20, t: 24, b: 34 }, iw = W - mg.l - mg.r, ih = H - mg.t - mg.b;
  const xs = [], ys = [];
  for (let i = 0; i <= 240; i++) {
    const t = c.tMin + (c.tMax - c.tMin) * (i / 240);
    xs.push(t);
    ys.push(feeImpliedApy(c, t));
  }
  const finiteYs = ys.filter(Number.isFinite);
  const topRaw = Math.max(...finiteYs, hasOpp && opp > 0 ? opp : 0, 0.1);
  const yt = niceTicks(0, topRaw * 1.15, 5);
  const y0 = 0, y1 = Math.max(topRaw * 1.12, yt.at(-1));
  const X = (x) => mg.l + ((x - c.tMin) / (c.tMax - c.tMin)) * iw;
  const Y = (y) => mg.t + (1 - (Math.min(Math.max(y, y0), y1) - y0) / (y1 - y0)) * ih;
  const path = xs.map((x, i) => `${i ? "L" : "M"}${X(x).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join("");

  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Implied APY of paying the claim fee early">`;
  for (const v of yt) {
    s += `<line x1="${mg.l}" x2="${W - mg.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="${GRID}"/>`;
    s += `<text x="${mg.l - 8}" y="${Y(v) + 4}" text-anchor="end" class="tk">${pct(v, 0)}</text>`;
  }
  s += `<line x1="${mg.l}" x2="${W - mg.r}" y1="${mg.t + ih}" y2="${mg.t + ih}" stroke="#9aa3b5"/>`;
  const step = W < 520 ? 3 : 1;
  for (let t = Math.ceil(c.tMin); t <= c.tMax; t += 1) {
    s += `<line x1="${X(t)}" x2="${X(t)}" y1="${mg.t + ih}" y2="${mg.t + ih + 4}" stroke="#9aa3b5"/>`;
    if ((t - Math.ceil(c.tMin)) % step === 0 || t === Math.floor(c.tMax)) s += `<text x="${X(t)}" y="${mg.t + ih + 19}" text-anchor="middle" class="tk">${t}</text>`;
  }
  if (hasOpp && !cross.never && cross.from != null && cross.to != null) {
    s += `<rect x="${X(cross.from)}" y="${mg.t}" width="${Math.max(0, X(cross.to) - X(cross.from))}" height="${ih}" fill="rgba(29,122,70,.08)"/>`;
    if (!cross.always) {
      s += `<line x1="${X(cross.from)}" x2="${X(cross.from)}" y1="${mg.t}" y2="${mg.t + ih}" stroke="${GREEN}" stroke-dasharray="4 4"/>`;
      const right = X(cross.from) < mg.l + iw * 0.72;
      s += `<text x="${X(cross.from) + (right ? 6 : -6)}" y="${mg.t + 12}" text-anchor="${right ? "start" : "end"}" class="bl">claim from day ${dayStr(cross.from)}</text>`;
    }
  }
  if (hasOpp && opp > 0 && opp <= y1) {
    s += `<line x1="${mg.l}" x2="${W - mg.r}" y1="${Y(opp)}" y2="${Y(opp)}" stroke="${GREEN}" stroke-width="2" stroke-dasharray="6 4"/>`;
    s += `<text x="${W - mg.r - 4}" y="${Y(opp) - 7}" text-anchor="end" class="bl" fill="${GREEN}">Opp. yield ${pct(opp, 1)}</text>`;
  }
  s += `<path d="${path}" fill="none" stroke="${BLUE}" stroke-width="3" stroke-linejoin="round"/>`;
  for (const r of rows) {
    const cx = X(r.t), cy = Y(r.apy);
    const tip = `${r.isLimit ? `Limit t → ${dayStr(r.t)}d` : `Day ${dayStr(r.t)} (${dh(r.t)}) · ${dh(r.remaining)} left`}: fee ${pct(r.claimFee, 2)} · ${pct(r.apy, 1)} APY (${pct(r.apr, 1)} APR)`;
    s += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.isLimit ? 4.5 : 3}" fill="${r.isLimit ? "#fff" : BLUE}" stroke="${BLUE}" stroke-width="${r.isLimit ? 2.5 : 1}"><title>${tip}</title></circle>`;
  }
  const midT = (c.tMin + c.tMax) / 2, midApy = feeImpliedApy(c, midT);
  const anchors = [
    { x: c.tMin, y: startApy, lbl: `${pct(startApy, 1)}`, right: true, dy: -10 },
    { x: midT, y: midApy, lbl: `${pct(midApy, 1)}`, right: true, dy: -10 },
    { x: c.tMax, y: lim.apy, lbl: `${pct(lim.apy, 1)}`, right: false, dy: -10 },
  ];
  for (const a of anchors) {
    if (!Number.isFinite(a.y)) continue;
    s += `<circle cx="${X(a.x).toFixed(1)}" cy="${Y(a.y).toFixed(1)}" r="5" fill="#fff" stroke="${BLUE}" stroke-width="2.5"/>`;
    s += `<text x="${X(a.x) + (a.right ? 8 : -8)}" y="${Y(a.y) + a.dy}" text-anchor="${a.right ? "start" : "end"}" class="pl">${a.lbl}</text>`;
  }
  s += `</svg>`;
  el.innerHTML = s;
}

// ---------- tabs ----------
function activate(tabId, push) {
  for (const t of document.querySelectorAll(".tab")) {
    const on = t.id === tabId;
    t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = !on;
  }
  if (push) history.replaceState(null, "", location.pathname + location.search + ($(tabId).dataset.hash || ""));
  if (tabId === "tabSell") {
    if (!started || !state.updated || Date.now() - state.updated.getTime() > REFRESH_MS) { started = true; refresh(); }
    render();
  } else if (tabId === "tabDebt") {
    window.dispatchEvent(new Event("debt-tab-shown"));
  } else {
    window.dispatchEvent(new Event("resize")); // let the buy-side charts re-measure after being hidden
  }
}
const sellVisible = () => !$("paneSell").hidden && document.visibilityState === "visible";
const TAB_ORDER = ["tabBuy", "tabSell", "tabDebt"];
const tabFromHash = () => (location.hash === "#sell" ? "tabSell" : location.hash === "#debt" ? "tabDebt" : "tabBuy");

document.querySelectorAll(".tab").forEach((t) => {
  t.addEventListener("click", () => activate(t.id, true));
  t.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const i = TAB_ORDER.indexOf(t.id);
    const next = TAB_ORDER[(i + (e.key === "ArrowRight" ? 1 : TAB_ORDER.length - 1)) % TAB_ORDER.length];
    activate(next, true); $(next).focus();
  });
});
window.addEventListener("hashchange", () => activate(tabFromHash(), false));

// ---------- inputs ----------
let debounce;
const onAmount = () => { render(); clearTimeout(debounce); debounce = setTimeout(refresh, DEBOUNCE_MS); };
$("sellAmount").addEventListener("input", onAmount);
$("sellForm").addEventListener("submit", (e) => { e.preventDefault(); clearTimeout(debounce); refresh(); });
$("sDexInput").addEventListener("input", () => { state.dexTouched = true; render(); });
$("sApyInput").addEventListener("input", () => { state.apyTouched = true; render(); });
$("sGasToggle").addEventListener("change", render);
$("sUseDex").addEventListener("click", () => { state.dexTouched = false; render(); });
$("sUseApy").addEventListener("click", () => { state.apyTouched = false; render(); });
$("sOppInput").addEventListener("input", () => { state.oppTouched = true; render(); });
$("sUseOpp").addEventListener("click", () => { state.oppTouched = false; render(); });
$("sellStepToggle").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-step]");
  if (!btn) return;
  state.feeApyStep = parseFloat(btn.dataset.step) || 0.5;
  for (const b of $("sellStepToggle").querySelectorAll("button[data-step]")) b.setAttribute("aria-pressed", String(b === btn));
  render();
});
let rz; window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { if (!$("paneSell").hidden) render(); }, 120); });
setInterval(() => { if (sellVisible() && !loading) refresh(); }, REFRESH_MS);
document.addEventListener("visibilitychange", () => { if (sellVisible() && state.updated && Date.now() - state.updated.getTime() > REFRESH_MS) refresh(); });

activate(tabFromHash(), false);
