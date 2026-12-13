import { ethers } from "https://cdn.jsdelivr.net/npm/ethers@6.13.5/+esm";
import { pickBestBuyChain } from "./sell-math.js";
import { fetchSolanaBuyQuote, jupiterSwapLink } from "./solana.js";
import { fetchMonadBuyQuote, monadSwapLink } from "./monad.js";

const RPC_URL = "https://ethereum-rpc.publicnode.com/2376b275d18176b907569c0db67d2918a323d0b2a598dd1dee4fd49d2e4865ce";
const KYBER_URL = "https://aggregator-api.kyberswap.com/ethereum/api/v1/routes";
const QUOTE_TO = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const REDEEM_DAYS = 20;
// The vault's 0.1% unlockingFee is already netted out of previewWithdraw/previewRedeem (the redeem rate).
// At the end of the schedule the receipt charges feeCurve.minFee (0% on-chain; analysis.js updates it live).
const claimFeeAtFullCooldown = () => (window.APYX_CURVE ? window.APYX_CURVE.minFee : 0);
const NATIVE_APY_LOOKBACK_SECONDS = 60 * 60;
const ETHEREUM_AVERAGE_BLOCK_SECONDS = 12;
const YEAR_SECONDS = 365 * 24 * 60 * 60;
const REDEEM_RATE_TTL_MS = 60_000;
const NATIVE_APY_RETRY_INITIAL_MS = 5_000;
const NATIVE_APY_RETRY_MAX_MS = 60_000;
const WAD = 10n ** 18n;

const TOKENS = {
  apxUSD: {
    address: "0x98A878b1Cd98131B271883B390f68D2c90674665",
    decimals: 18,
  },
  apyUSD: {
    address: "0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A",
    decimals: 18,
  },
  USDC: {
    address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    decimals: 6,
  },
};

const ABI = [
  "function previewWithdraw(uint256 assets) view returns (uint256 shares)",
  "function previewRedeem(uint256 shares) view returns (uint256 assets)",
];

const provider = new ethers.JsonRpcProvider(RPC_URL, 1);

const els = {
  form: document.querySelector("#arbForm"),
  amount: document.querySelector("#amountInput"),
  inputUsd: document.querySelector("#inputUsdMetric"),
  button: document.querySelector(".quote-button"),
  buttonText: document.querySelector(".quote-button span"),
  panel: document.querySelector(".arb-panel"),
  status: document.querySelector("#statusPill"),
  apr: document.querySelector("#aprMetric"),
  nativeApy: document.querySelector("#nativeApyMetric"),
  output: document.querySelector("#outputMetric"),
  outputUsd: document.querySelector("#outputUsdMetric"),
  net: document.querySelector("#netMetric"),
  netUsd: document.querySelector("#netUsdMetric"),
  profit: document.querySelector("#profitMetric"),
  profitUsd: document.querySelector("#profitUsdMetric"),
  spread: document.querySelector("#spreadMetric"),
  rate: document.querySelector("#rateMetric"),
  fairValue: document.querySelector("#fairValueMetric"),
  swapLink: document.querySelector("#swapLink"),
  swapLinkSol: document.querySelector("#swapLinkSol"),
  swapLinkMon: document.querySelector("#swapLinkMon"),
  discountHero: document.querySelector("#discountHero"),
  discount: document.querySelector("#discountMetric"),
  discountBestChain: document.querySelector("#discountBestChain"),
  discountDetail: document.querySelector("#discountDetail"),
  buyChainCompare: document.querySelector("#buyChainCompare"),
  buyChainEth: document.querySelector("#buyChainEth"),
  buyEthBadge: document.querySelector("#buyEthBadge"),
  buyEthDisc: document.querySelector("#buyEthDisc"),
  buyEthPrice: document.querySelector("#buyEthPrice"),
  buyEthSub: document.querySelector("#buyEthSub"),
  buyChainSol: document.querySelector("#buyChainSol"),
  buySolBadge: document.querySelector("#buySolBadge"),
  buySolDisc: document.querySelector("#buySolDisc"),
  buySolPrice: document.querySelector("#buySolPrice"),
  buySolSub: document.querySelector("#buySolSub"),
  buyChainMon: document.querySelector("#buyChainMon"),
  buyMonBadge: document.querySelector("#buyMonBadge"),
  buyMonDisc: document.querySelector("#buyMonDisc"),
  buyMonPrice: document.querySelector("#buyMonPrice"),
  buyMonSub: document.querySelector("#buyMonSub"),
  discountSource: document.querySelector("#discountSource"),
  discountUpdated: document.querySelector("#discountUpdated"),
};

let latestFairValue = null;
let latestNativeApy = null;
let nativeApyRequest = null;
let nativeApyRetryTimer = null;
let nativeApyRetryDelay = NATIVE_APY_RETRY_INITIAL_MS;
let redeemRateCache = null;
let redeemRateRequest = null;

function parseAmount(value) {
  const normalized = String(value || "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(normalized) || Number(normalized) <= 0) {
    throw new Error("Invalid amount");
  }
  return ethers.parseUnits(normalized, TOKENS.apxUSD.decimals);
}

function numberFromWei(value, decimals = 18) {
  return Number(ethers.formatUnits(value, decimals));
}

function formatAmount(value, digits = 2) {
  if (!Number.isFinite(value)) return "--";
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: digits,
  }).format(value);
}

function formatPercent(value) {
  if (!Number.isFinite(value)) return "--";
  return `${formatAmount(value, 2)}%`;
}

function formatUsd(value) {
  if (!Number.isFinite(value)) return "--";
  return `$${formatAmount(value, 2)}`;
}

function readInputNumber() {
  return Number(String(els.amount.value || "").replace(/,/g, ""));
}

function updateInputUsd() {
  const input = readInputNumber();
  els.inputUsd.textContent = Number.isFinite(input) && input > 0 && Number.isFinite(latestFairValue)
    ? `≈ ${formatUsd(input * latestFairValue)}`
    : "--";
}

function setStatus(text, mode = "ready") {
  els.status.classList.toggle("loading", mode === "loading");
  els.status.classList.toggle("error", mode === "error");
  els.status.querySelector("strong").textContent = text;
}

function setSigned(el, value) {
  const finite = Number.isFinite(value);
  el.classList.toggle("positive", finite && value >= 0);
  el.classList.toggle("negative", finite && value < 0);
}

async function fetchQuote(amountInWei, tokenOut = TOKENS.apyUSD) {
  const url = new URL(KYBER_URL);
  url.searchParams.set("tokenIn", TOKENS.apxUSD.address);
  url.searchParams.set("tokenOut", tokenOut.address);
  url.searchParams.set("amountIn", amountInWei.toString());
  url.searchParams.set("to", QUOTE_TO);

  const response = await fetch(url, {
    headers: {
      accept: "application/json",
      "x-client-id": "apyx-static-arb",
    },
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`KyberSwap HTTP ${response.status}: ${text.slice(0, 180)}`);
  }

  const payload = JSON.parse(text);
  const data = payload?.data || payload;
  const summary = data?.routeSummary || data?.route || data;
  const amountOut = summary?.amountOut || summary?.outputAmount || summary?.amount_out;
  if (!amountOut) throw new Error("KyberSwap returned no route");

  return {
    amountOutWei: BigInt(amountOut),
    routeName: summary?.route?.[0]?.[0]?.exchange || summary?.route?.[0]?.[0]?.poolType || "route",
  };
}

async function fetchRedeemRate() {
  const contract = new ethers.Contract(TOKENS.apyUSD.address, ABI, provider);
  const assets = ethers.parseUnits("1000", TOKENS.apxUSD.decimals);

  try {
    const shares = await contract.previewWithdraw(assets);
    if (shares <= 0n) throw new Error("previewWithdraw returned zero");
    return numberFromWei((assets * WAD) / shares, 18);
  } catch {
    return numberFromWei(await contract.previewRedeem(WAD), TOKENS.apxUSD.decimals);
  }
}

async function getRedeemRate() {
  const now = Date.now();
  if (redeemRateCache && now - redeemRateCache.timestamp < REDEEM_RATE_TTL_MS) {
    return redeemRateCache.value;
  }
  if (redeemRateRequest) return redeemRateRequest;

  redeemRateRequest = fetchRedeemRate()
    .then((redeemRate) => {
      redeemRateCache = {
        value: redeemRate,
        timestamp: Date.now(),
      };
      return redeemRate;
    })
    .finally(() => {
      redeemRateRequest = null;
    });

  return redeemRateRequest;
}

async function fetchNativeApy() {
  const contract = new ethers.Contract(TOKENS.apyUSD.address, ABI, provider);
  const latestBlock = await provider.getBlock("latest");
  if (!latestBlock) throw new Error("No latest block");

  const lookbackBlocks = Math.round(NATIVE_APY_LOOKBACK_SECONDS / ETHEREUM_AVERAGE_BLOCK_SECONDS);
  const pastBlockNumber = Math.max(0, latestBlock.number - lookbackBlocks);
  const pastBlock = await provider.getBlock(pastBlockNumber);
  if (!pastBlock) throw new Error("No historical block");

  const [currentAssets, pastAssets] = await Promise.all([
    contract.previewRedeem(WAD, { blockTag: latestBlock.number }),
    contract.previewRedeem(WAD, { blockTag: pastBlock.number }),
  ]);

  const currentRate = numberFromWei(currentAssets, TOKENS.apxUSD.decimals);
  const pastRate = numberFromWei(pastAssets, TOKENS.apxUSD.decimals);
  const elapsedSeconds = latestBlock.timestamp - pastBlock.timestamp;

  if (currentRate <= 0 || pastRate <= 0 || elapsedSeconds <= 0) {
    throw new Error("Invalid on-chain native APY window");
  }

  return (Math.pow(currentRate / pastRate, YEAR_SECONDS / elapsedSeconds) - 1) * 100;
}

function scheduleNativeApyRetry() {
  if (Number.isFinite(latestNativeApy) || nativeApyRequest || nativeApyRetryTimer) return;

  nativeApyRetryTimer = window.setTimeout(() => {
    nativeApyRetryTimer = null;
    loadNativeApy();
  }, nativeApyRetryDelay);
  nativeApyRetryDelay = Math.min(nativeApyRetryDelay * 2, NATIVE_APY_RETRY_MAX_MS);
}

async function loadNativeApy() {
  if (Number.isFinite(latestNativeApy)) return latestNativeApy;
  if (nativeApyRequest) return nativeApyRequest;

  if (nativeApyRetryTimer) {
    window.clearTimeout(nativeApyRetryTimer);
    nativeApyRetryTimer = null;
  }

  els.nativeApy.textContent = "Loading";
  nativeApyRequest = fetchNativeApy()
    .then((nativeApy) => {
      latestNativeApy = nativeApy;
      nativeApyRetryDelay = NATIVE_APY_RETRY_INITIAL_MS;
      els.nativeApy.textContent = formatPercent(nativeApy);
      window.dispatchEvent(new CustomEvent("apyx:native", { detail: { nativeApy } }));
      return nativeApy;
    })
    .catch(() => {
      els.nativeApy.textContent = "Loading";
      return null;
    })
    .finally(() => {
      nativeApyRequest = null;
      if (!Number.isFinite(latestNativeApy)) scheduleNativeApyRetry();
    });

  return nativeApyRequest;
}

function swapLink(amount) {
  const url = new URL("https://meta.matcha.xyz/");
  url.searchParams.set("chainId", "1");
  url.searchParams.set("sellToken", TOKENS.apxUSD.address.toLowerCase());
  url.searchParams.set("buyToken", TOKENS.apyUSD.address.toLowerCase());
  url.searchParams.set("sellAmount", amount);
  return url.toString();
}

function setMetricsError() {
  for (const k of ["apr", "output", "outputUsd", "net", "netUsd", "profit", "profitUsd", "spread"]) els[k].textContent = "--";
}

// ---------- Live refresh (top input → quote → results, current discount, recommendation, curves) ----------
// The KyberSwap quote is for the amount typed in the top input, so the price (incl. price impact), the
// headline discount, the optimal-claim card and the lower section's live discount all share one basis.
// discount = 1 − DEX price / gross apxUSD redemption value per apyUSD
//   DEX price   = input apxUSD / apyUSD out (KyberSwap; fallback: DexScreener spot of the deepest pool)
//   gross value = redeem rate (previewWithdraw, net of the vault fee) × (1 + vault unlockingFee)
const REFRESH_MS = 30_000;
const INPUT_DEBOUNCE_MS = 400;
const FAIR_REF_APX = 10_000; // fair value (USD per apxUSD) is a per-unit price, quoted at a fixed reference size
const DEXSCREENER_URL = `https://api.dexscreener.com/latest/dex/tokens/${TOKENS.apyUSD.address}`;
let refreshSeq = 0;
let lastDiscount = null;
let debounceTimer = null;

const vaultFee = () => (window.APYX_CURVE ? window.APYX_CURVE.vaultFee : 0.001);

async function fetchDexScreenerPrice(inputAmount) {
  const response = await fetch(DEXSCREENER_URL, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`DexScreener HTTP ${response.status}`);
  const payload = await response.json();
  const apx = TOKENS.apxUSD.address.toLowerCase();
  const apy = TOKENS.apyUSD.address.toLowerCase();
  const pairs = (payload?.pairs || []).filter((pair) =>
    pair?.chainId === "ethereum"
    && pair?.baseToken?.address?.toLowerCase() === apy && pair?.quoteToken?.address?.toLowerCase() === apx
    && Number(pair.priceNative) > 0);
  if (!pairs.length) throw new Error("DexScreener: no apyUSD/apxUSD pool");
  pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
  const top = pairs[0];
  const price = Number(top.priceNative);
  return {
    chain: "ethereum",
    chainLabel: "Ethereum",
    shortLabel: "ETH",
    out: Number.isFinite(inputAmount) && inputAmount > 0 ? inputAmount / price : NaN,
    price,
    source: `DexScreener · ${top.dexId} pool`,
    isFallback: true,
    size: "Spot (no size)",
    detail: "Spot price of the deepest Ethereum apyUSD/apxUSD pool (KyberSwap quote unavailable)",
  };
}

async function fetchEthereumBuyQuote(amountInWei, input) {
  try {
    const quote = await fetchQuote(amountInWei, TOKENS.apyUSD);
    const out = numberFromWei(quote.amountOutWei, TOKENS.apyUSD.decimals);
    if (out <= 0) throw new Error("KyberSwap returned zero output");
    return {
      chain: "ethereum",
      chainLabel: "Ethereum",
      shortLabel: "ETH",
      out,
      price: input / out,
      source: "KyberSwap quote",
      isFallback: false,
      size: `${formatAmount(input, 2)} apxUSD → apyUSD (top input)`,
      detail: "Includes price impact for the input amount",
    };
  } catch (err) {
    return await fetchDexScreenerPrice(input).catch(() => { throw err; });
  }
}

function renderBuyChainCard(entry, bestEntry, cardEl, badgeEl, discEl, priceEl, subEl) {
  if (!entry) {
    cardEl.classList.remove("best");
    cardEl.classList.add("unavailable");
    badgeEl.className = "chain-badge err";
    badgeEl.textContent = "Unavailable";
    discEl.textContent = "--";
    discEl.classList.remove("positive", "negative");
    priceEl.textContent = "--";
    subEl.textContent = "Quote unavailable";
    return;
  }

  const isBest = bestEntry && entry.chain === bestEntry.chain;
  const lowLiq = !isBest && Number.isFinite(entry.discount) && entry.discount < -0.5;
  cardEl.classList.toggle("best", Boolean(isBest));
  cardEl.classList.remove("unavailable");

  if (isBest) {
    badgeEl.className = "chain-badge best";
    badgeEl.textContent = entry.isFallback ? "Best · Spot" : "Best";
  } else if (entry.isFallback && !bestEntry?.isFallback) {
    badgeEl.className = "chain-badge spot";
    badgeEl.textContent = "Spot";
  } else if (lowLiq) {
    badgeEl.className = "chain-badge err";
    badgeEl.textContent = "Low liq";
  } else if (bestEntry && Number.isFinite(entry.discount) && Number.isFinite(bestEntry.discount)) {
    const diffPts = (entry.discount - bestEntry.discount) * 100;
    badgeEl.className = "chain-badge diff";
    badgeEl.textContent = `${diffPts >= 0 ? "+" : "−"}${Math.abs(diffPts).toFixed(2)}%`;
  } else {
    badgeEl.className = "chain-badge";
    badgeEl.textContent = "--";
  }

  discEl.textContent = lowLiq ? "Low liq" : formatPercent(entry.discount * 100);
  discEl.title = Number.isFinite(entry.discount) ? formatPercent(entry.discount * 100) : "";
  setSigned(discEl, entry.discount);
  priceEl.textContent = lowLiq && entry.price > 100 ? ">100 apxUSD/apyUSD" : `${formatAmount(entry.price, 5)} apxUSD/apyUSD`;
  priceEl.title = `${formatAmount(entry.price, 5)} apxUSD/apyUSD`;
  const outTxt = Number.isFinite(entry.out) ? `${formatAmount(entry.out, 2)} apyUSD` : "Spot";
  subEl.textContent = `${outTxt} · ${entry.source}`;
  subEl.title = subEl.textContent;
}

function renderDiscount() {
  if (!lastDiscount) return;
  const d = lastDiscount;
  els.discount.textContent = formatPercent(d.discount * 100);
  setSigned(els.discount, d.discount);
  if (els.discountBestChain) {
    els.discountBestChain.hidden = !d.chainLabel;
    els.discountBestChain.textContent = d.chainLabel ? `Best: ${d.chainLabel}` : "";
  }
  els.discountDetail.textContent = "";
  els.discountDetail.hidden = true;
  if (els.buyChainCompare) {
    els.buyChainCompare.hidden = false;
    const eth = d.chains?.ethereum || null;
    const sol = d.chains?.solana || null;
    const mon = d.chains?.monad || null;
    renderBuyChainCard(eth, d, els.buyChainEth, els.buyEthBadge, els.buyEthDisc, els.buyEthPrice, els.buyEthSub);
    renderBuyChainCard(sol, d, els.buyChainSol, els.buySolBadge, els.buySolDisc, els.buySolPrice, els.buySolSub);
    renderBuyChainCard(mon, d, els.buyChainMon, els.buyMonBadge, els.buyMonDisc, els.buyMonPrice, els.buyMonSub);
  }
  if (els.swapLink && els.swapLinkSol && els.swapLinkMon) {
    els.swapLink.classList.toggle("best", d.chain === "ethereum");
    els.swapLinkSol.classList.toggle("best", d.chain === "solana");
    els.swapLinkMon.classList.toggle("best", d.chain === "monad");
  }
  document.querySelector("#discountRows").hidden = false;
  document.querySelector("#dPrice").textContent = formatAmount(d.price, 5);
  document.querySelector("#dGross").textContent = formatAmount(d.gross, 5);
  document.querySelector("#dSize").textContent = d.size;
  document.querySelector("#dNote").textContent = d.detail;
  els.discountSource.textContent = d.chainLabel ? `${d.chainLabel} · ${d.source}` : d.source;
  els.discountUpdated.textContent = new Date(d.time).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function publishDiscount(comparison, redeemRate, amount) {
  const gross = redeemRate * (1 + vaultFee());
  const attach = (entry) => (entry ? { ...entry, discount: 1 - entry.price / gross } : null);
  const eth = attach(comparison.eth);
  const sol = attach(comparison.sol);
  const mon = attach(comparison.monad);
  const chains = { ethereum: eth, solana: sol, monad: mon };
  const best = chains[comparison.best.chain];
  lastDiscount = {
    ...best,
    redeemRate,
    gross,
    amount,
    time: Date.now(),
    chains,
  };
  els.discountHero.classList.remove("error");
  renderDiscount();
  window.APYX_LIVE_DISCOUNT = lastDiscount;
  window.dispatchEvent(new CustomEvent("apyx:discount", { detail: lastDiscount }));
}

function discountError() {
  els.discountHero.classList.add("error");
  els.discountDetail.hidden = false;
  els.discountDetail.textContent = lastDiscount
    ? "Refresh failed (KyberSwap, DexScreener or RPC unreachable); showing last value. Retrying…"
    : "Couldn't load the live DEX price (KyberSwap, DexScreener or RPC unreachable). Retrying…";
  if (!lastDiscount) els.discountSource.textContent = "unavailable";
  window.dispatchEvent(new CustomEvent("apyx:discount-error"));
}

function setLoading(on) {
  els.panel.classList.toggle("updating", on);
  els.discountHero.classList.toggle("loading", on);
  els.button.disabled = on;
  els.buttonText.textContent = on ? "Updating" : "Calculate";
  if (on) setStatus("Loading", "loading");
}

async function calculate() {
  window.clearTimeout(debounceTimer);
  debounceTimer = null;
  const amountText = String(els.amount.value || "").trim().replace(/,/g, "");
  const seq = ++refreshSeq;
  let amountInWei;
  try {
    amountInWei = parseAmount(amountText);
  } catch {
    setMetricsError();
    setLoading(false);
    setStatus("Invalid amount", "error");
    return;
  }
  const input = Number(amountText);
  els.swapLink.href = swapLink(amountText);
  if (els.swapLinkSol) els.swapLinkSol.href = jupiterSwapLink("buy");
  if (els.swapLinkMon) els.swapLinkMon.href = monadSwapLink("buy");
  setLoading(true);
  if (!Number.isFinite(latestNativeApy)) loadNativeApy().catch(() => {});

  const [ethR, solR, monR, fairR, rateR] = await Promise.allSettled([
    fetchEthereumBuyQuote(amountInWei, input),
    fetchSolanaBuyQuote(input),
    fetchMonadBuyQuote(input),
    fetchQuote(ethers.parseUnits(String(FAIR_REF_APX), TOKENS.apxUSD.decimals), TOKENS.USDC),
    getRedeemRate(),
  ]);
  if (seq !== refreshSeq) return; // a newer input superseded this request

  try {
    if (fairR.status === "fulfilled") {
      latestFairValue = numberFromWei(fairR.value.amountOutWei, TOKENS.USDC.decimals) / FAIR_REF_APX;
    }
    if (rateR.status !== "fulfilled") throw new Error("redeem rate unavailable");
    const redeemRate = rateR.value;
    const fairValue = latestFairValue;
    els.rate.textContent = formatAmount(redeemRate, 5);
    els.fairValue.textContent = Number.isFinite(fairValue) ? `$${formatAmount(fairValue, 4)}` : "--";
    updateInputUsd();

    const ethQuote = ethR.status === "fulfilled" ? ethR.value : null;
    const solQuote = solR.status === "fulfilled" ? solR.value : null;
    const monQuote = monR.status === "fulfilled" ? monR.value : null;
    const comparison = pickBestBuyChain([ethQuote, solQuote, monQuote]);
    if (comparison) publishDiscount(comparison, redeemRate, input); else discountError();

    const best = comparison?.best;
    if (!best || best.isFallback || !Number.isFinite(best.out) || best.out <= 0) throw new Error("quote unavailable");
    const output = best.out;
    const gross = output * redeemRate;
    const net = gross * (1 - claimFeeAtFullCooldown());
    const profit = net - input;
    const spread = (profit / input) * 100;
    const apy = (Math.pow(1 + spread / 100, 365 / REDEEM_DAYS) - 1) * 100;
    const netUsd = net * fairValue;
    const profitUsd = profit * fairValue;

    els.output.textContent = formatAmount(output, 2);
    els.outputUsd.textContent = `≈ ${formatUsd(netUsd)}`;
    els.net.textContent = formatAmount(net, 2);
    els.netUsd.textContent = `≈ ${formatUsd(netUsd)}`;
    els.profit.textContent = formatAmount(profit, 2);
    els.profitUsd.textContent = `≈ ${formatUsd(profitUsd)}`;
    els.spread.textContent = formatPercent(spread);
    els.apr.textContent = formatPercent(apy);
    setSigned(els.profit, profit);
    setSigned(els.spread, spread);
    setSigned(els.apr, apy);
    setLoading(false);
    setStatus("Live");
    window.dispatchEvent(new CustomEvent("apyx:live", {
      detail: { input, escrow: gross, fairValue, nativeApy: latestNativeApy },
    }));
  } catch {
    setMetricsError();
    setLoading(false);
    setStatus("Error", "error");
  }
}

function scheduleCalculate() {
  window.clearTimeout(debounceTimer);
  els.swapLink.href = swapLink(String(els.amount.value || "").trim().replace(/,/g, ""));
  updateInputUsd();
  debounceTimer = window.setTimeout(() => { debounceTimer = null; calculate().catch(() => {}); }, INPUT_DEBOUNCE_MS);
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  calculate().catch(() => {});
});
let lastAmountSeen = els.amount.value;
for (const ev of ["input", "change", "keyup", "paste"]) {
  els.amount.addEventListener(ev, () => {
    if (els.amount.value === lastAmountSeen && ev !== "change") return;
    lastAmountSeen = els.amount.value;
    scheduleCalculate();
  });
}

// Vault fee may update once on-chain params load; recompute the headline without refetching.
window.addEventListener("apyx:curve", () => {
  if (!lastDiscount) return;
  const gross = lastDiscount.redeemRate * (1 + vaultFee());
  lastDiscount.gross = gross;
  lastDiscount.discount = 1 - lastDiscount.price / gross;
  if (lastDiscount.chains) {
    for (const key of ["ethereum", "solana", "monad"]) {
      const entry = lastDiscount.chains[key];
      if (entry && Number.isFinite(entry.price)) {
        entry.discount = 1 - entry.price / gross;
      }
    }
  }
  renderDiscount();
  window.dispatchEvent(new CustomEvent("apyx:discount", { detail: lastDiscount }));
});

loadNativeApy().catch(() => {});
calculate().catch(() => {});
window.setInterval(() => {
  if (debounceTimer) return; // a debounced re-quote for a new input is about to run
  calculate().catch(() => {});
}, REFRESH_MS);
