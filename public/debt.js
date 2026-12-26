// "Debt & Unlocks" tab: live Morpho Blue + Kamino Apyx Market + UnlockReceipt NFTs + scenario planner.
// Both wallet inputs start empty and persist to localStorage once entered.
import { ethers } from "https://cdn.jsdelivr.net/npm/ethers@6.13.5/+esm";
import { DEFAULT_CURVE, DEFAULT_VAULT_FEE } from "./sell-math.js";
import {
  aprToApy,
  apyToApr,
  irmBorrowApr,
  simulateIrmPath,
  compareEarlyUnlockVsWait,
  buildArbLadder,
  optimalArbSplit,
  kaminoMarginalRate,
  kaminoLiquidationMetrics,
  compareSellDexVsUnlock,
} from "./debt-math.js";

const $ = (id) => document.getElementById(id);

const APX = "0x98A878b1Cd98131B271883B390f68D2c90674665";
const APY_TOKEN = "0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A";
const RECEIPT = "0x9bf51F33955EC70f87C4b5C49441815589043237";
const MORPHO_GQL = "https://api.morpho.org/graphql";
const KAMINO_MARKET = "3aUnPBJLWVy62i9jPt8WpVRm6KWuo2qBaWJmEJVdYywS";
const KAMINO_API = `https://api.kamino.finance/kamino-market/${KAMINO_MARKET}`;
const KYBER_URL = "https://aggregator-api.kyberswap.com/ethereum/api/v1/routes";
const QUOTE_TO = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const RPCS = [
  "https://ethereum-rpc.publicnode.com/2376b275d18176b907569c0db67d2918a323d0b2a598dd1dee4fd49d2e4865ce",
  "https://ethereum-rpc.publicnode.com",
  "https://eth.drpc.org",
];
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const RECEIPT_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function getReceipt(uint256) view returns (uint208 assets, uint208 feeInAssets, uint48 createdAt, uint48 claimableAt)",
  "function previewClaim(uint256) view returns (uint256)",
  "function currentFee(uint256) view returns (uint256)",
  "function feeCurve() view returns (uint256 minFee, uint256 maxFee, uint48 minDuration, uint48 maxDuration, uint256 k)",
];
const VAULT_ABI = [
  "function convertToAssets(uint256) view returns (uint256)",
  "function unlockingFee() view returns (uint256)",
];

const LS_EVM = "apyx_debt_evm_wallet";
const LS_SOL = "apyx_debt_sol_wallet";
const NAVY = "#14213d", BLUE = "#2b4bb3", GRID = "#dfe3ec", MUTED = "#5b6475", RED = "#b4232c", GREEN = "#1d7a46", AMBER = "#9a6700";

const state = {
  evm: "",
  sol: "",
  loading: false,
  selectedTokenId: null,
  selectedMarketId: null,
  driftOn: true,
  kAddApx: 17000,
  kNewApyPct: 11.0,
  kRateTouched: false,
  curve: { ...DEFAULT_CURVE },
  vaultFee: DEFAULT_VAULT_FEE,
  grossRate: 1.48,
  unlocks: [],
  morpho: [],
  kamino: null,
  buyQuotes: [],
  sellQuoteRate: NaN,
  errors: [],
  updated: null,
};

// ---------- formatting ----------
const pct = (v, dg = 2) => (Number.isFinite(v) ? `${v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(dg)}%` : "--");
const spct = (v, dg = 2) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(dg)}%` : "--");
const num = (v, dg = 0) => (Number.isFinite(v) ? `${v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: dg, maximumFractionDigits: dg })}` : "--");
const snum = (v, dg = 0) => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: dg, maximumFractionDigits: dg })}` : "--");
const usd = (v, dg = 0) => (Number.isFinite(v) ? `${v < 0 ? "−" : ""}$${num(Math.abs(v), dg)}` : "--");
const shortAddr = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "--");
const fmtDate = (sec) => new Date(sec * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const timeStr = (d) => d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function toUnits18(amount) {
  const s = Number(amount).toFixed(6);
  const [i, f = ""] = s.split(".");
  return (BigInt(i || "0") * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18))).toString();
}

function niceTicks(lo, hi, n = 5) {
  const span = hi - lo || 1;
  const raw = span / n;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) || 10 * mag;
  const out = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

// ---------- RPC & API fetchers ----------
async function rpcRaw(method, params) {
  let last;
  for (const url of RPCS) {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const j = await r.json();
      if (j.result !== undefined && j.result !== null) return j.result;
      last = new Error(j.error?.message || "empty rpc result");
    } catch (e) { last = e; }
  }
  throw last || new Error("RPC failed");
}

function getProvider() {
  return new ethers.JsonRpcProvider(RPCS[0], 1);
}

async function fetchChainMeta(provider) {
  const receipt = new ethers.Contract(RECEIPT, RECEIPT_ABI, provider);
  const vault = new ethers.Contract(APY_TOKEN, VAULT_ABI, provider);
  const [fc, c2a, uf] = await Promise.all([receipt.feeCurve(), vault.convertToAssets(10n ** 18n), vault.unlockingFee()]);
  return {
    curve: {
      minFee: Number(fc.minFee) / 1e18,
      maxFee: Number(fc.maxFee) / 1e18,
      tMin: Number(fc.minDuration) / 86400,
      tMax: Number(fc.maxDuration) / 86400,
      k: Number(fc.k) / 1e18,
    },
    grossRate: Number(c2a) / 1e18,
    vaultFee: Number(uf) / 1e18,
  };
}

async function fetchUnlocks(wallet, provider, curve) {
  const receipt = new ethers.Contract(RECEIPT, RECEIPT_ABI, provider);
  const bal = Number(await receipt.balanceOf(wallet));
  if (bal === 0) return [];

  const latestHex = await rpcRaw("eth_blockNumber", []);
  const latest = parseInt(latestHex, 16);
  const pad = "0x" + wallet.slice(2).toLowerCase().padStart(64, "0");
  const candidateIds = new Set();
  const chunk = 48_000;
  // Scan back ~250k blocks (~35 days) in chunks
  for (let to = latest; to > Math.max(0, latest - 250_000); to -= chunk) {
    const from = Math.max(0, to - chunk + 1);
    const logs = await rpcRaw("eth_getLogs", [{
      address: RECEIPT,
      fromBlock: "0x" + from.toString(16),
      toBlock: "0x" + to.toString(16),
      topics: [TRANSFER_TOPIC, null, pad],
    }]).catch(() => []);
    for (const l of logs) {
      if (l.topics && l.topics[3]) candidateIds.add(BigInt(l.topics[3]).toString());
    }
    if (candidateIds.size >= bal) {
      // Quick verify ownership count before stopping early
      const owned = [];
      for (const id of candidateIds) {
        try {
          const owner = await receipt.ownerOf(id);
          if (owner.toLowerCase() === wallet.toLowerCase()) owned.push(id);
        } catch {}
      }
      if (owned.length >= bal) break;
    }
  }

  const nowSec = Date.now() / 1000;
  const out = [];
  for (const id of candidateIds) {
    try {
      const owner = await receipt.ownerOf(id);
      if (owner.toLowerCase() !== wallet.toLowerCase()) continue;
      const [rec, netNow, feeNow] = await Promise.all([
        receipt.getReceipt(id),
        receipt.previewClaim(id),
        receipt.currentFee(id),
      ]);
      const gross = Number(rec.assets) / 1e18;
      const net = Number(netNow) / 1e18;
      const fee = Number(feeNow) / 1e18;
      const createdAt = Number(rec.createdAt);
      const matureAt = createdAt + curve.tMax * 86400;
      const daysLeft = Math.max(0, (matureAt - nowSec) / 86400);
      const feeRatio = gross > 0 ? fee / gross : 0;
      out.push({ tokenId: id, gross, net, fee, feeRatio, createdAt, claimableAt: Number(rec.claimableAt), matureAt, daysLeft });
    } catch {}
  }
  return out.sort((a, b) => a.matureAt - b.matureAt);
}

async function fetchMorphoPositions(wallet) {
  const query = `
    query($addr: String!) {
      userByAddress(chainId: 1, address: $addr) {
        marketPositions {
          healthFactor
          state { borrowAssets borrowAssetsUsd collateral collateralUsd }
          market {
            marketId
            lltv
            loanAsset { symbol decimals price { usd } }
            collateralAsset { symbol decimals price { usd } }
            state { borrowApy supplyApy utilization supplyAssets borrowAssets liquidityAssets rateAtTarget }
          }
        }
      }
    }
  `;
  const r = await fetch(MORPHO_GQL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables: { addr: wallet } }),
  });
  if (!r.ok) throw new Error(`Morpho API ${r.status}`);
  const j = await r.json();
  const list = j?.data?.userByAddress?.marketPositions || [];
  const positions = [];
  for (const p of list) {
    const m = p.market;
    const ms = m.state;
    const ld = m.loanAsset.decimals;
    const cd = m.collateralAsset.decimals;
    const borrow = Number(p.state.borrowAssets || 0) / 10 ** ld;
    const coll = Number(p.state.collateral || 0) / 10 ** cd;
    if (borrow < 1 && coll < 1) continue;
    if (m.loanAsset.symbol !== "apxUSD") continue;
    const lltv = Number(m.lltv) / 1e18;
    const hf = p.healthFactor;
    const oracleRate = coll > 0 && hf ? (hf * borrow / lltv) / coll : NaN;
    const mSupply = Number(ms.supplyAssets) / 10 ** ld;
    const mBorrow = Number(ms.borrowAssets) / 10 ** ld;
    const driftPerDay = ms.utilization > 0.9 ? 50 * ((ms.utilization - 0.9) / 0.1) / 365 : 0;
    positions.push({
      marketId: m.marketId,
      pair: `${m.collateralAsset.symbol} / ${m.loanAsset.symbol}`,
      colSym: m.collateralAsset.symbol,
      loanSym: m.loanAsset.symbol,
      coll,
      collUsd: p.state.collateralUsd || 0,
      colPx: m.collateralAsset.price?.usd || 0,
      borrow,
      borrowUsd: p.state.borrowAssetsUsd || 0,
      apxPx: m.loanAsset.price?.usd || 1,
      hf,
      lltv,
      oracleRate,
      util: ms.utilization,
      borrowApy: ms.borrowApy,
      borrowApr: apyToApr(ms.borrowApy),
      supplyApy: ms.supplyApy,
      mSupply,
      mBorrow,
      rateAtTarget: Number(ms.rateAtTarget),
      driftPerDay,
    });
  }
  return positions.sort((a, b) => b.borrowApy - a.borrowApy);
}

async function fetchKaminoPosition(wallet) {
  const [obsRes, metricsRes] = await Promise.all([
    fetch(`${KAMINO_API}/users/${wallet}/obligations`),
    fetch(`${KAMINO_API}/reserves/metrics`),
  ]);
  if (!obsRes.ok) throw new Error(`Kamino API ${obsRes.status}`);
  const obs = await obsRes.json();
  const metrics = await metricsRes.json();
  if (!obs || !obs.length) return null;

  const ob = obs[0];
  const rs = ob.refreshedStats;
  const resMap = Object.fromEntries(metrics.map((m) => [m.reserve, m]));
  const bySym = Object.fromEntries(metrics.map((m) => [m.liquidityToken, m]));

  const apyRes = bySym.apyUSD;
  const apxRes = bySym.apxUSD;
  const usdcRes = bySym.USDC;
  const apyPx = apyRes ? Number(apyRes.totalSupplyUsd) / Number(apyRes.totalSupply) : 1;
  const apxPx = apxRes ? Number(apxRes.totalSupplyUsd) / Number(apxRes.totalSupply) : 1;
  const usdcPx = usdcRes ? Number(usdcRes.totalSupplyUsd) / Number(usdcRes.totalSupply) : 1;

  let apxDebtAmt = 0, usdcDebtAmt = 0, apxDebtApy = apxRes ? Number(apxRes.borrowApy) : 0, usdcDebtApy = usdcRes ? Number(usdcRes.borrowApy) : 0;
  for (const b of ob.state.borrows || []) {
    if (b.borrowReserve === "11111111111111111111111111111111") continue;
    const r = resMap[b.borrowReserve];
    if (!r) continue;
    const amt = Number(b.borrowedAmountOutsideElevationGroups) / 1e6;
    if (r.liquidityToken === "apxUSD") apxDebtAmt += amt;
    if (r.liquidityToken === "USDC") usdcDebtAmt += amt;
  }

  const collUsd = Number(rs.userTotalDeposit);
  const totalBorrowUsd = Number(rs.userTotalBorrow);
  const usdcDebtUsd = usdcDebtAmt * usdcPx;
  const apxDebtUsd = Math.max(0, totalBorrowUsd - usdcDebtUsd);
  const liqLtv = Number(rs.liquidationLtv);
  const maxLtv = apyRes ? Number(apyRes.maxLtv) || 0.7 : 0.7;

  return {
    collUsd,
    totalBorrowUsd,
    apxDebtAmt,
    apxDebtUsd,
    apxDebtApy,
    usdcDebtAmt,
    usdcDebtUsd,
    usdcDebtApy,
    apyPx,
    apxPx,
    liqLtv,
    maxLtv,
    poolSupply: apxRes ? Number(apxRes.totalSupply) : 0,
    poolBorrow: apxRes ? Number(apxRes.totalBorrow) : 0,
    metrics: kaminoLiquidationMetrics({ collUsd, apxDebtUsd, usdcDebtUsd, liqLtv, maxLtv, apyUsdPrice: apyPx }),
  };
}

async function kyberRoute(tokenIn, tokenOut, amountIn) {
  const url = new URL(KYBER_URL);
  url.searchParams.set("tokenIn", tokenIn);
  url.searchParams.set("tokenOut", tokenOut);
  url.searchParams.set("amountIn", toUnits18(amountIn));
  url.searchParams.set("to", QUOTE_TO);
  const r = await fetch(url, { headers: { accept: "application/json", "x-client-id": "apyx-debt-tab" } });
  if (!r.ok) throw new Error(`Kyber ${r.status}`);
  const out = (await r.json())?.data?.routeSummary?.amountOut;
  if (!out) throw new Error("Kyber no route");
  return Number(BigInt(out)) / 1e18;
}

async function fetchQuotes(totalAmount) {
  const realTotal = totalAmount > 0 ? Math.round(totalAmount) : 150_000;
  const step = realTotal <= 100_000 ? 25_000 : 50_000;
  const sizes = [];
  for (let s = step; s < realTotal - 1000; s += step) sizes.push(s);
  sizes.push(realTotal);

  const buyPromises = sizes.map((size) =>
    kyberRoute(APX, APY_TOKEN, size).then((apyOut) => ({ size, apyOut })).catch(() => null),
  );
  const sellPromise = kyberRoute(APY_TOKEN, APX, 40_000).then((out) => out / 40_000).catch(() => NaN);
  const [buys, sellRate] = await Promise.all([Promise.all(buyPromises), sellPromise]);
  return { buyQuotes: buys.filter(Boolean), sellQuoteRate: sellRate };
}

// ---------- main refresh ----------
async function refresh() {
  if (state.loading) return;
  const evm = ($("dEvmWallet")?.value || "").trim();
  const sol = ($("dSolWallet")?.value || "").trim();
  state.evm = evm;
  state.sol = sol;
  if (evm) localStorage.setItem(LS_EVM, evm); else localStorage.removeItem(LS_EVM);
  if (sol) localStorage.setItem(LS_SOL, sol); else localStorage.removeItem(LS_SOL);

  state.errors = [];
  const validEvm = /^0x[a-fA-F0-9]{40}$/.test(evm);
  const validSol = sol.length >= 32 && sol.length <= 48;

  if (!validEvm && !validSol) {
    state.unlocks = [];
    state.morpho = [];
    state.kamino = null;
    render();
    return;
  }

  state.loading = true;
  renderStatus("Loading…");
  try {
    const provider = getProvider();
    const meta = await fetchChainMeta(provider).catch(() => null);
    if (meta) {
      state.curve = meta.curve;
      state.grossRate = meta.grossRate;
      state.vaultFee = meta.vaultFee;
    }

    const tasks = [];
    if (validEvm) {
      tasks.push(
        fetchUnlocks(evm, provider, state.curve)
          .then((u) => { state.unlocks = u; })
          .catch((e) => state.errors.push(`Unlocks: ${e.message}`)),
        fetchMorphoPositions(evm)
          .then((m) => { state.morpho = m; })
          .catch((e) => state.errors.push(`Morpho: ${e.message}`)),
      );
    } else {
      state.unlocks = [];
      state.morpho = [];
    }

    if (validSol) {
      tasks.push(
        fetchKaminoPosition(sol)
          .then((k) => {
            state.kamino = k;
            if (k && !state.kRateTouched) {
              const est = +((k.apxDebtApy * 100) + 1.0).toFixed(2);
              state.kNewApyPct = est;
              const inp = $("dKRate");
              if (inp) inp.value = String(est);
            }
          })
          .catch((e) => state.errors.push(`Kamino: ${e.message}`)),
      );
    } else {
      state.kamino = null;
    }

    await Promise.all(tasks);

    // Select first unlock by default
    if (state.unlocks.length && !state.unlocks.some((u) => u.tokenId === state.selectedTokenId)) {
      state.selectedTokenId = state.unlocks[0].tokenId;
    }
    // Select highest borrow APY Morpho market by default
    if (state.morpho.length && !state.morpho.some((m) => m.marketId === state.selectedMarketId)) {
      state.selectedMarketId = state.morpho[0].marketId;
    }

    const totalUnlocks = state.unlocks.reduce((s, u) => s + u.gross, 0);
    const q = await fetchQuotes(totalUnlocks || 150_000).catch(() => ({ buyQuotes: [], sellQuoteRate: NaN }));
    state.buyQuotes = q.buyQuotes;
    state.sellQuoteRate = q.sellQuoteRate;

    state.updated = new Date();
  } finally {
    state.loading = false;
    renderStatus(state.errors.length ? `Updated with ${state.errors.length} warning(s)` : `Updated ${timeStr(state.updated || new Date())}`);
    render();
  }
}

function renderStatus(txt) {
  const el = $("dStatus");
  if (el) el.textContent = txt;
}

// ---------- SVG Charts ----------
function renderLadderChart(tranches, morphoList, kaminoMargApy) {
  const el = $("dLadderChart");
  if (!el) return;
  if (!tranches.length) {
    el.innerHTML = `<div class="d-empty">Load a wallet (with live Kyber quotes) to plot marginal arb APY vs debt rates.</div>`;
    return;
  }

  const W = Math.max(360, el.clientWidth || 720), H = 260;
  const ml = 50, mr = 24, mt = 28, mb = 36;
  const pw = W - ml - mr, ph = H - mt - mb;
  const halo = `paint-order="stroke" stroke="#fbf9f3" stroke-width="5" stroke-linejoin="round"`;

  const refLines = [];
  const targetMorpho = morphoList.find((m) => m.marketId === state.selectedMarketId) || morphoList[0];
  const otherMorpho = morphoList.find((m) => targetMorpho && m.marketId !== targetMorpho.marketId);
  if (targetMorpho) refLines.push({ label: `${targetMorpho.colSym.startsWith("PT-") ? "PT-feb" : targetMorpho.colSym} borrow (target)`, val: targetMorpho.borrowApy, color: RED, dash: "" });
  if (otherMorpho) refLines.push({ label: `${otherMorpho.colSym.startsWith("PT-") ? "PT-feb" : otherMorpho.colSym} borrow`, val: otherMorpho.borrowApy, color: AMBER, dash: "5,4" });
  if (Number.isFinite(kaminoMargApy) && kaminoMargApy > 0) refLines.push({ label: "Kamino marginal", val: kaminoMargApy, color: GREEN, dash: "3,3" });

  const maxX = tranches[tranches.length - 1].to;
  const allY = [...tranches.map((t) => t.marginalApy), ...refLines.map((r) => r.val), 0.1];
  const yMax = Math.max(...allY) * 1.15;
  const yMin = Math.min(0, ...allY);
  const X = (v) => ml + (v / maxX) * pw;
  const Y = (v) => mt + ph - ((v - yMin) / (yMax - yMin || 1)) * ph;

  let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Marginal arbitrage APY ladder">`;
  for (const ty of niceTicks(yMin, yMax, 5)) {
    const yy = Y(ty);
    s += `<line x1="${ml}" x2="${W - mr}" y1="${yy}" y2="${yy}" stroke="${GRID}"/>`;
    s += `<text x="${ml - 6}" y="${yy + 4}" text-anchor="end" font-size="11" fill="${MUTED}">${(ty * 100).toFixed(0)}%</text>`;
  }

  const hurdle = targetMorpho ? targetMorpho.borrowApy : Infinity;
  for (const t of tranches) {
    const x0 = X(t.from) + 4;
    const x1 = X(t.to) - 4;
    const bw = Math.max(8, x1 - x0);
    const y0 = Y(Math.max(0, t.marginalApy));
    const yBase = Y(0);
    const wins = t.marginalApy > hurdle;
    const fill = wins ? "rgba(29,122,70,0.82)" : "rgba(43,75,179,0.28)";
    const stroke = wins ? GREEN : BLUE;
    s += `<rect x="${x0}" y="${Math.min(y0, yBase)}" width="${bw}" height="${Math.max(2, Math.abs(yBase - y0))}" rx="4" fill="${fill}" stroke="${stroke}" stroke-width="1"/>`;
    s += `<text x="${x0 + bw / 2}" y="${Math.min(y0, yBase) - 6}" text-anchor="middle" font-size="11.5" font-weight="800" fill="${wins ? GREEN : NAVY}" ${halo}>${(t.marginalApy * 100).toFixed(1)}%</text>`;
    s += `<text x="${x0 + bw / 2}" y="${H - 12}" text-anchor="middle" font-size="11" font-weight="600" fill="${MUTED}">${Math.round(t.from / 1000)}–${Math.round(t.to / 1000)}k</text>`;
  }

  for (const r of refLines) {
    const yy = Y(r.val);
    s += `<line x1="${ml}" x2="${W - mr}" y1="${yy}" y2="${yy}" stroke="${r.color}" stroke-width="2" ${r.dash ? `stroke-dasharray="${r.dash}"` : ""}/>`;
    s += `<text x="${W - mr - 4}" y="${yy - 6}" text-anchor="end" font-size="11" font-weight="800" fill="${r.color}" ${halo}>${r.label} ${(r.val * 100).toFixed(1)}%</text>`;
  }

  s += `</svg>`;
  el.innerHTML = s;
}

function renderWaitChart(selectedUnlock, morphoMarket, driftOn) {
  const el = $("dWaitChart");
  if (!el) return;
  if (!selectedUnlock || !morphoMarket) {
    el.innerHTML = `<div class="d-empty">Select an unlock and load a Morpho position to compare waiting vs paying the early-unlock fee.</div>`;
    return;
  }

  const maxD = Math.max(1, Math.min(20, Math.ceil(selectedUnlock.daysLeft * 1.4)));
  const W = Math.max(360, el.clientWidth || 720), H = 240;
  const ml = 56, mr = 24, mt = 28, mb = 32;
  const pw = W - ml - mr, ph = H - mt - mb;
  const halo = `paint-order="stroke" stroke="#fbf9f3" stroke-width="5" stroke-linejoin="round"`;

  const pts = [];
  const feeAmt = selectedUnlock.fee;
  const netRepay = Math.max(0, selectedUnlock.gross - feeAmt);
  const remDebt = Math.max(0, morphoMarket.borrow - netRepay);
  const mBorrowAfter = Math.max(0, morphoMarket.mBorrow - netRepay);
  const apr0 = irmBorrowApr(morphoMarket.mBorrow / morphoMarket.mSupply, morphoMarket.rateAtTarget);
  const apr1 = irmBorrowApr(mBorrowAfter / morphoMarket.mSupply, morphoMarket.rateAtTarget);

  for (let i = 0; i <= 40; i++) {
    const d = (maxD * i) / 40;
    let saved = 0;
    if (driftOn) {
      const w = simulateIrmPath({ debt: morphoMarket.borrow, mSupply: morphoMarket.mSupply, mBorrow: morphoMarket.mBorrow, rateAtTargetPerSec: morphoMarket.rateAtTarget, days: d, steps: 120 });
      const rp = simulateIrmPath({ debt: remDebt, mSupply: morphoMarket.mSupply, mBorrow: mBorrowAfter, rateAtTargetPerSec: morphoMarket.rateAtTarget, days: d, steps: 120 });
      saved = w.cost - rp.cost;
    } else {
      saved = (netRepay * apr0 + remDebt * (apr0 - apr1)) * (d / 365);
    }
    pts.push({ d, saved });
  }

  const yMax = Math.max(feeAmt * 1.35, ...pts.map((p) => p.saved)) * 1.08 || 100;
  const X = (d) => ml + (d / maxD) * pw;
  const Y = (v) => mt + ph - (v / yMax) * ph;

  let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Wait vs early-unlock fee">`;
  for (const ty of niceTicks(0, yMax, 5)) {
    const yy = Y(ty);
    s += `<line x1="${ml}" x2="${W - mr}" y1="${yy}" y2="${yy}" stroke="${GRID}"/>`;
    s += `<text x="${ml - 6}" y="${yy + 4}" text-anchor="end" font-size="11" fill="${MUTED}">${num(ty)}</text>`;
  }
  for (const tx of niceTicks(0, maxD, 5)) {
    const xx = X(tx);
    s += `<text x="${xx}" y="${H - 10}" text-anchor="middle" font-size="10.5" fill="${MUTED}">${+tx.toFixed(1)}d</text>`;
  }

  const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"}${X(p.d).toFixed(1)},${Y(p.saved).toFixed(1)}`).join(" ");
  s += `<path d="${linePath}" fill="none" stroke="${BLUE}" stroke-width="2.5"/>`;

  // Fee horizontal line (label on the left so it never collides with the BE crossing dot)
  const fy = Y(feeAmt);
  s += `<line x1="${ml}" x2="${W - mr}" y1="${fy}" y2="${fy}" stroke="${RED}" stroke-width="2" stroke-dasharray="6,4"/>`;
  s += `<text x="${ml + 6}" y="${fy - 6}" text-anchor="start" font-size="11" font-weight="800" fill="${RED}" ${halo}>Early fee: ${num(feeAmt)} apxUSD</text>`;

  // Vertical marker for actual remaining days
  const md = Math.min(maxD, selectedUnlock.daysLeft);
  const mx = X(md);
  s += `<line x1="${mx}" x2="${mx}" y1="${mt}" y2="${H - mb}" stroke="${NAVY}" stroke-width="1.5" stroke-dasharray="3,3"/>`;
  s += `<text x="${mx}" y="${mt - 8}" text-anchor="middle" font-size="10.5" font-weight="700" fill="${NAVY}" ${halo}>Matures (${selectedUnlock.daysLeft.toFixed(1)}d)</text>`;

  // Crossing point
  const cross = pts.find((p) => p.saved >= feeAmt);
  if (cross) {
    s += `<circle cx="${X(cross.d)}" cy="${Y(cross.saved)}" r="4.5" fill="${GREEN}"/>`;
    s += `<text x="${X(cross.d)}" y="${Y(cross.saved) - 10}" text-anchor="middle" font-size="10.5" font-weight="800" fill="${GREEN}" ${halo}>BE ${cross.d.toFixed(1)}d</text>`;
  }

  s += `</svg>`;
  el.innerHTML = s;
}

// ---------- main render ----------
function render() {
  const empty = !state.unlocks.length && !state.morpho.length && !state.kamino;
  $("dEmptyState").hidden = !empty;
  $("dContent").hidden = empty;
  if (empty) {
    if (state.errors.length) {
      $("dEmptyState").innerHTML = `<p>${state.errors.join(" · ")}</p>`;
    } else {
      $("dEmptyState").innerHTML = `<p>Enter your Ethereum and/or Solana wallet above and click <strong>Load positions</strong> to fetch live Morpho, Kamino, and UnlockReceipt data.</p>`;
    }
    return;
  }

  const mainMorpho = state.morpho.find((m) => m.marketId === state.selectedMarketId) || state.morpho[0] || null;
  const selUnlock = state.unlocks.find((u) => u.tokenId === state.selectedTokenId) || state.unlocks[0] || null;

  // 1. Verdict strip
  // Card A: Early unlock
  if (selUnlock && mainMorpho) {
    const cmp = compareEarlyUnlockVsWait({
      grossAmount: selUnlock.gross,
      feeRatio: selUnlock.feeRatio,
      daysRemaining: Math.max(0.05, selUnlock.daysLeft),
      userDebt: mainMorpho.borrow,
      mSupply: mainMorpho.mSupply,
      mBorrow: mainMorpho.mBorrow,
      rateAtTargetPerSec: mainMorpho.rateAtTarget,
    });
    const bestNet = state.driftOn ? cmp.netDynamic : cmp.netStatic;
    const pay = bestNet > 0;
    $("vUnlock").textContent = pay ? "Pay fee today" : "Wait for maturity";
    $("vUnlock").className = pay ? "ok" : "warn";
    $("vUnlockSub").textContent = `Implied ${pct(cmp.impliedApr, 1)} APR vs ${pct(mainMorpho.borrowApy, 1)} APY · net ${snum(bestNet)} apxUSD`;
  } else {
    $("vUnlock").textContent = "--";
    $("vUnlock").className = "";
    $("vUnlockSub").textContent = "No active unlock or Morpho position";
  }

  // Card B: Optimal arb split
  const ladder = state.buyQuotes.length
    ? buildArbLadder({ quotes: state.buyQuotes, grossRate: state.grossRate, curve: state.curve, vaultFee: state.vaultFee, holdDays: state.curve.tMax })
    : [];
  const hurdleApy = mainMorpho ? mainMorpho.borrowApy : 0;
  const split = optimalArbSplit(ladder, hurdleApy);
  const fmtK = (v) => `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k`;
  if (ladder.length && mainMorpho) {
    $("vSplit").textContent = split.arbAmount > 0 && split.repayAmount > 0
      ? `${fmtK(split.arbAmount)} Arb · ${fmtK(split.repayAmount)} Repay`
      : split.arbAmount > 0
        ? `Arb all (${fmtK(split.arbAmount)})`
        : `Repay all (${fmtK(split.repayAmount)})`;
    $("vSplit").className = split.arbAmount > 0 ? "ok" : "blue";
    $("vSplitSub").textContent = `Of ${fmtK(split.total)} total unlocks · hurdle ${pct(hurdleApy, 1)} (${mainMorpho.colSym}) · 20d arb ${snum(split.arbGain)} apxUSD`;
  } else {
    $("vSplit").textContent = "--";
    $("vSplit").className = "";
    $("vSplitSub").textContent = "Waiting for Buy quotes";
  }

  // Card C: Kamino rotation
  let kMarg = null;
  if (state.kamino && mainMorpho && state.kAddApx > 0) {
    kMarg = kaminoMarginalRate({
      existingDebt: state.kamino.apxDebtAmt,
      existingApy: state.kamino.apxDebtApy,
      addDebt: state.kAddApx,
      newApy: state.kNewApyPct / 100,
    });
    const spread = mainMorpho.borrowApy - kMarg.effectiveMarginalApy;
    $("vKamino").textContent = spread > 0 ? `Rotate (+${(spread * 100).toFixed(1)} pp)` : "Hold (negative spread)";
    $("vKamino").className = spread > 0 ? "ok" : "warn";
    $("vKaminoSub").textContent = `Marginal ${pct(kMarg.effectiveMarginalApy, 2)} vs Morpho ${pct(mainMorpho.borrowApy, 2)} · ${snum(state.kAddApx * spread)} apxUSD/yr`;
  } else {
    $("vKamino").textContent = "--";
    $("vKamino").className = "";
    $("vKaminoSub").textContent = "Add Solana wallet to evaluate Kamino";
  }

  // 2. Unlocks table
  const uBody = $("dUnlockRows");
  uBody.innerHTML = state.unlocks.length
    ? state.unlocks.map((u) => {
        const impliedApr = u.daysLeft > 0 ? u.feeRatio * (365 / u.daysLeft) : 0;
        const sel = selUnlock && selUnlock.tokenId === u.tokenId;
        return `<tr class="${sel ? "selected-row" : ""}" data-tid="${u.tokenId}">
          <td>#${u.tokenId}${sel ? ' <span class="tag">selected</span>' : ""}</td>
          <td>${num(u.gross, 0)} apxUSD</td>
          <td>${fmtDate(u.matureAt)} (${u.daysLeft.toFixed(1)}d)</td>
          <td>${pct(u.feeRatio, 2)} (${num(u.fee, 0)} apxUSD)</td>
          <td class="apy-strong">${pct(impliedApr, 1)} APR</td>
          <td>${num(u.net, 0)} apxUSD</td>
        </tr>`;
      }).join("")
    : `<tr><td colspan="6" style="text-align:center;color:#5b6475">No pending UnlockReceipt NFTs found.</td></tr>`;

  // 3. Live positions table
  const pRows = [];
  for (const m of state.morpho) {
    const sel = mainMorpho && mainMorpho.marketId === m.marketId;
    pRows.push(`<tr class="${sel ? "selected-row" : ""}" data-mid="${m.marketId}">
      <td><strong>Morpho</strong> ${m.pair}${sel ? ' <span class="tag">selected</span>' : ""}</td>
      <td>${num(m.coll, 0)} ${m.colSym} <small>${usd(m.collUsd)}</small></td>
      <td>${num(m.borrow, 0)} ${m.loanSym} <small>${usd(m.borrowUsd)}</small></td>
      <td>HF ${m.hf ? m.hf.toFixed(4) : "--"} <small>LLTV ${pct(m.lltv, 1)}</small></td>
      <td>${pct(m.util, 2)} <small>drift ${spct(m.driftPerDay, 2)}/d</small></td>
      <td class="apy-strong">${pct(m.borrowApy, 2)} <small>Supply ${pct(m.supplyApy, 2)}</small></td>
    </tr>`);
  }
  if (state.kamino) {
    const k = state.kamino;
    pRows.push(`<tr>
      <td><strong>Kamino</strong> Apyx Market</td>
      <td>${num(k.collUsd / k.apyPx, 0)} apyUSD <small>${usd(k.collUsd)}</small></td>
      <td>${num(k.apxDebtAmt, 0)} apxUSD + ${num(k.usdcDebtAmt, 0)} USDC <small>${usd(k.totalBorrowUsd)}</small></td>
      <td>LTV ${pct(k.metrics.ltv, 2)} <small>HF ${k.metrics.hf.toFixed(3)}</small></td>
      <td>Pool ${pct(k.poolSupply > 0 ? k.poolBorrow / k.poolSupply : 0, 1)} <small>avail ${num(k.poolSupply - k.poolBorrow, 0)} apx</small></td>
      <td>apx ${pct(k.apxDebtApy, 2)} <small>USDC ${pct(k.usdcDebtApy, 2)}</small></td>
    </tr>`);
  }
  $("dPosRows").innerHTML = pRows.length
    ? pRows.join("")
    : `<tr><td colspan="6" style="text-align:center;color:#5b6475">No active Morpho or Kamino positions found.</td></tr>`;

  // 4. Charts
  renderLadderChart(ladder, state.morpho, kMarg ? kMarg.effectiveMarginalApy : NaN);
  renderWaitChart(selUnlock, mainMorpho, state.driftOn);

  // 5. Scenario comparison table
  const sRows = [];
  if (selUnlock && mainMorpho) {
    const cmp = compareEarlyUnlockVsWait({
      grossAmount: selUnlock.gross,
      feeRatio: selUnlock.feeRatio,
      daysRemaining: Math.max(0.05, selUnlock.daysLeft),
      userDebt: mainMorpho.borrow,
      mSupply: mainMorpho.mSupply,
      mBorrow: mainMorpho.mBorrow,
      rateAtTargetPerSec: mainMorpho.rateAtTarget,
    });
    sRows.push(`<tr>
      <td><strong>Wait until ${fmtDate(selUnlock.matureAt)} & repay</strong> <small>(baseline)</small></td>
      <td>0 apxUSD</td>
      <td>—</td>
      <td>HF ${(mainMorpho.hf * mainMorpho.borrow / Math.max(1, mainMorpho.borrow - selUnlock.gross)).toFixed(3)}</td>
      <td><span class="tag">baseline</span></td>
    </tr>`);
    sRows.push(`<tr>
      <td><strong>Pay early fee today & repay</strong> <small>(${pct(selUnlock.feeRatio, 2)} = ${num(cmp.feeAmount, 0)} apxUSD)</small></td>
      <td class="${cmp.netDynamic >= 0 ? "pos" : "neg"}">${snum(state.driftOn ? cmp.netDynamic : cmp.netStatic)} apxUSD</td>
      <td>${Number.isFinite(cmp.breakEvenDaysStatic) ? `${cmp.breakEvenDaysStatic.toFixed(1)}d` : "—"}</td>
      <td>HF ${(mainMorpho.hf * mainMorpho.borrow / Math.max(1, mainMorpho.borrow - cmp.netRepay)).toFixed(3)}</td>
      <td>${(state.driftOn ? cmp.netDynamic : cmp.netStatic) > 0 ? "✓ Wins" : "✗ Wait"}</td>
    </tr>`);
  }

  if (mainMorpho && mainMorpho.colSym === "apyUSD" && Number.isFinite(state.sellQuoteRate)) {
    const repayTot = state.unlocks.reduce((s, u) => s + u.gross, 0) || 0;
    const remDebt = Math.max(0, mainMorpho.borrow - repayTot);
    const reqApy = mainMorpho.oracleRate > 0 ? (mainMorpho.hf * remDebt / mainMorpho.lltv) / mainMorpho.oracleRate : 0;
    const wApy = Math.max(0, mainMorpho.coll - reqApy);
    if (wApy > 100) {
      const cmpDex = compareSellDexVsUnlock({
        apyAmount: wApy,
        oracleRate: mainMorpho.oracleRate,
        dexRate: state.sellQuoteRate,
        borrowApr: mainMorpho.borrowApr,
        days: state.curve.tMax,
      });
      sRows.push(`<tr>
        <td><strong>Sell ${num(wApy, 0)} apyUSD on DEX vs 20d unlock</strong> <small>(rate ${state.sellQuoteRate.toFixed(4)} vs ${mainMorpho.oracleRate.toFixed(4)})</small></td>
        <td class="${cmpDex.netDexVsUnlock >= 0 ? "pos" : "neg"}">${snum(cmpDex.netDexVsUnlock)} apxUSD</td>
        <td>≥ ${cmpDex.breakEvenRate.toFixed(4)}</td>
        <td>${pct(cmpDex.dexDiscountPct, 2)} disc</td>
        <td>${cmpDex.netDexVsUnlock >= 0 ? "✓ DEX" : "✗ 20d unlock"}</td>
      </tr>`);
    }
  }

  if (kMarg && state.kamino && mainMorpho && state.kAddApx > 0) {
    const k = state.kamino;
    const addUsd = state.kAddApx * k.apxPx;
    const reqApy = (mainMorpho.hf * Math.max(1, mainMorpho.borrow - state.kAddApx) / mainMorpho.lltv) / mainMorpho.oracleRate;
    const wApy = Math.max(0, mainMorpho.coll - reqApy);
    const post = kaminoLiquidationMetrics({
      collUsd: k.collUsd + wApy * k.apyPx,
      apxDebtUsd: k.apxDebtUsd + addUsd,
      usdcDebtUsd: k.usdcDebtUsd,
      liqLtv: k.liqLtv,
      maxLtv: k.maxLtv,
      apyUsdPrice: k.apyPx,
    });
    const yrSpread = state.kAddApx * (mainMorpho.borrowApy - kMarg.effectiveMarginalApy);
    sRows.push(`<tr>
      <td><strong>Rotate ${num(state.kAddApx, 0)} apxUSD → Kamino</strong> <small>(marg. ${pct(kMarg.effectiveMarginalApy, 2)} vs ${pct(mainMorpho.borrowApy, 2)})</small></td>
      <td class="${yrSpread >= 0 ? "pos" : "neg"}">${snum(yrSpread)} apxUSD/yr</td>
      <td>${pct(post.ltv, 2)} LTV</td>
      <td>Solo −${pct(post.soloDropPct, 1)} · Both −${pct(post.bothDropPct, 1)}</td>
      <td>${yrSpread > 0 ? "✓ Positive" : "✗ Negative"}</td>
    </tr>`);
  }

  $("dScenarioRows").innerHTML = sRows.join("");
}

// ---------- wire events ----------
function initDebtTab() {
  const evmEl = $("dEvmWallet");
  const solEl = $("dSolWallet");
  if (!evmEl || !solEl) return;

  // Start empty unless user previously saved them in localStorage
  evmEl.value = localStorage.getItem(LS_EVM) || "";
  solEl.value = localStorage.getItem(LS_SOL) || "";

  $("dForm")?.addEventListener("submit", (e) => { e.preventDefault(); refresh(); });
  $("dDriftToggle")?.addEventListener("click", () => {
    state.driftOn = !state.driftOn;
    $("dDriftToggle").setAttribute("aria-pressed", String(state.driftOn));
    $("dDriftToggle").textContent = state.driftOn ? "IRM drift: ON" : "IRM drift: OFF";
    render();
  });
  $("dUnlockRows")?.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-tid]");
    if (!tr) return;
    state.selectedTokenId = tr.dataset.tid;
    render();
  });
  $("dPosRows")?.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-mid]");
    if (!tr) return;
    state.selectedMarketId = tr.dataset.mid;
    render();
  });
  $("dKAdd")?.addEventListener("input", () => {
    const v = parseFloat($("dKAdd").value);
    state.kAddApx = Number.isFinite(v) && v >= 0 ? v : 0;
    render();
  });
  $("dKRate")?.addEventListener("input", () => {
    state.kRateTouched = true;
    const v = parseFloat($("dKRate").value);
    state.kNewApyPct = Number.isFinite(v) && v >= 0 ? v : 0;
    render();
  });

  let rz;
  window.addEventListener("resize", () => {
    clearTimeout(rz);
    rz = setTimeout(() => { if (!$("paneDebt")?.hidden) render(); }, 120);
  });

  if (evmEl.value || solEl.value) {
    // Auto-load only if the user previously saved a wallet address
    if (!$("paneDebt")?.hidden) refresh();
  }
}

window.addEventListener("debt-tab-shown", () => {
  if (!state.updated && ($("dEvmWallet")?.value || $("dSolWallet")?.value)) refresh();
  else render();
});

initDebtTab();
