import { priceImpact } from "./sell-math.js";

export const MONAD_TOKENS = {
  apxUSD: {
    address: "0x3D78455E22D5dd49709eC135A59CB1c5a87AC3C6",
    decimals: 18,
  },
  apyUSD: {
    address: "0xFD957D7E27D239da5455b82303b2F618f73a9C49",
    decimals: 18,
  },
};

const KYBER_MONAD_URL = "https://aggregator-api.kyberswap.com/monad/api/v1/routes";
const OPENOCEAN_MONAD_URL = "https://open-api.openocean.finance/v4/monad/quote";
const DEXSCREENER_MONAD_URL = `https://api.dexscreener.com/latest/dex/tokens/${MONAD_TOKENS.apyUSD.address}`;
const QUOTE_TO = "0xd8da6bf26964af9d7eed9e03e53415d37aa96045";
const QUOTE_TIMEOUT_MS = 10_000;

/**
 * Convert a human token amount into an integer 18-decimal base-unit string for Monad ERC-20 tokens.
 */
export function toMonadUnits(amount, decimals = 18) {
  const raw = String(amount ?? "").trim().replace(/,/g, "");
  if (!raw) throw new Error("Invalid Monad amount");

  let normalized = raw;
  if (/^[+-]?\d+(\.\d+)?[eE][+-]?\d+$/.test(raw)) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) throw new Error("Invalid Monad amount");
    normalized = num.toFixed(decimals);
  }

  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new Error("Invalid Monad amount");
  }

  const [whole, frac = ""] = normalized.split(".");
  const paddedFrac = (frac + "0".repeat(decimals)).slice(0, decimals);
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(paddedFrac || "0");
  if (units <= 0n) throw new Error("Monad amount must be positive");
  return units.toString();
}

export function monadSwapLink(direction = "buy") {
  const apx = MONAD_TOKENS.apxUSD.address;
  const apy = MONAD_TOKENS.apyUSD.address;
  return direction === "sell"
    ? `https://kyberswap.com/swap/monad/${apy}-to-${apx}`
    : `https://kyberswap.com/swap/monad/${apx}-to-${apy}`;
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = QUOTE_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json", ...headers },
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 140)}`);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function unitsToNumber(unitsStr, decimals = 18) {
  const units = BigInt(unitsStr);
  const scale = 10n ** BigInt(decimals);
  const whole = units / scale;
  const frac = units % scale;
  return Number(whole) + Number(frac) / Number(scale);
}

async function fetchKyberMonad(tokenIn, tokenOut, amountUnits) {
  const url = new URL(KYBER_MONAD_URL);
  url.searchParams.set("tokenIn", tokenIn);
  url.searchParams.set("tokenOut", tokenOut);
  url.searchParams.set("amountIn", String(amountUnits));
  url.searchParams.set("to", QUOTE_TO);

  const payload = await fetchJsonWithTimeout(url.toString(), { "x-client-id": "apyx-static-arb" });
  const summary = payload?.data?.routeSummary;
  const amountOut = summary?.amountOut;
  if (!amountOut) throw new Error("KyberSwap Monad returned no route");

  const outUnits = BigInt(amountOut);
  if (outUnits <= 0n) throw new Error("KyberSwap Monad returned zero output");

  const exchanges = [...new Set(
    (summary?.route || [])
      .flat()
      .map((leg) => leg?.exchange || leg?.poolType)
      .filter(Boolean),
  )];

  const gasUsd = Number(summary?.gasUsd);
  return {
    outAmount: unitsToNumber(amountOut, 18),
    gasUsd: Number.isFinite(gasUsd) ? gasUsd : NaN,
    source: exchanges.length ? `KyberSwap (${exchanges.join(" + ")})` : "KyberSwap",
  };
}

async function fetchOpenOceanMonad(tokenIn, tokenOut, amountUnits) {
  const url = new URL(OPENOCEAN_MONAD_URL);
  url.searchParams.set("inTokenAddress", tokenIn);
  url.searchParams.set("outTokenAddress", tokenOut);
  url.searchParams.set("amountDecimals", String(amountUnits));
  url.searchParams.set("gasPrice", "1");

  const payload = await fetchJsonWithTimeout(url.toString());
  const data = payload?.data;
  const amountOut = data?.outAmount;
  if (!amountOut || payload?.code !== 200) throw new Error("OpenOcean Monad returned no route");

  const outUnits = BigInt(amountOut);
  if (outUnits <= 0n) throw new Error("OpenOcean Monad returned zero output");

  const dexes = [...new Set(
    (data?.dexes || [])
      .filter((d) => Number(d?.swapAmount) > 0)
      .map((d) => d?.dexCode)
      .filter(Boolean),
  )];

  return {
    outAmount: unitsToNumber(amountOut, 18),
    gasUsd: NaN,
    source: dexes.length ? `OpenOcean (${dexes.join(" + ")})` : "OpenOcean",
  };
}

export async function fetchMonadAggregatorQuote(tokenIn, tokenOut, amountUnits) {
  try {
    return await fetchKyberMonad(tokenIn, tokenOut, amountUnits);
  } catch (kyberErr) {
    try {
      return await fetchOpenOceanMonad(tokenIn, tokenOut, amountUnits);
    } catch (ooErr) {
      throw new Error(`${kyberErr.message}; ${ooErr.message}`);
    }
  }
}

export async function fetchMonadDexScreenerSpot() {
  const payload = await fetchJsonWithTimeout(DEXSCREENER_MONAD_URL);
  const apx = MONAD_TOKENS.apxUSD.address.toLowerCase();
  const apy = MONAD_TOKENS.apyUSD.address.toLowerCase();
  const candidates = [];

  for (const pair of payload?.pairs || []) {
    if (pair?.chainId !== "monad") continue;
    const base = pair?.baseToken?.address?.toLowerCase();
    const quote = pair?.quoteToken?.address?.toLowerCase();
    const native = Number(pair?.priceNative);
    if (!Number.isFinite(native) || native <= 0) continue;

    if (base === apy && quote === apx) {
      candidates.push({ price: native, dex: pair.dexId || "pool", liq: pair.liquidity?.usd || 0 });
    } else if (base === apx && quote === apy) {
      candidates.push({ price: 1 / native, dex: pair.dexId || "pool", liq: pair.liquidity?.usd || 0 });
    }
  }

  if (!candidates.length) throw new Error("DexScreener Monad: no apyUSD/apxUSD pair");
  candidates.sort((a, b) => b.liq - a.liq);
  return candidates[0];
}

function formatSizeNum(value) {
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export async function fetchMonadBuyQuote(amountApx) {
  const units = toMonadUnits(amountApx, MONAD_TOKENS.apxUSD.decimals);
  const actualIn = unitsToNumber(units, MONAD_TOKENS.apxUSD.decimals);
  try {
    const q = await fetchMonadAggregatorQuote(MONAD_TOKENS.apxUSD.address, MONAD_TOKENS.apyUSD.address, units);
    const price = actualIn / q.outAmount;
    if (!Number.isFinite(price) || price <= 0) throw new Error("Invalid Monad buy price");
    return {
      chain: "monad",
      chainLabel: "Monad",
      shortLabel: "MON",
      out: q.outAmount,
      price,
      source: q.source,
      isFallback: false,
      size: `${formatSizeNum(actualIn)} apxUSD → apyUSD (top input)`,
      detail: "Includes price impact for the input amount",
    };
  } catch (err) {
    const spot = await fetchMonadDexScreenerSpot();
    return {
      chain: "monad",
      chainLabel: "Monad",
      shortLabel: "MON",
      out: actualIn / spot.price,
      price: spot.price,
      source: `DexScreener · ${spot.dex} pool`,
      isFallback: true,
      size: "Spot (no size)",
      detail: "Spot price of the deepest Monad apyUSD/apxUSD pool (aggregator quote unavailable)",
      fallback: err.message,
    };
  }
}

export async function fetchMonadSellQuote(amountApy, spotSize = 100) {
  const numAmount = Number(amountApy);
  const sizeUnits = toMonadUnits(amountApy, MONAD_TOKENS.apyUSD.decimals);
  const actualIn = unitsToNumber(sizeUnits, MONAD_TOKENS.apyUSD.decimals);
  const spotUnits = toMonadUnits(spotSize, MONAD_TOKENS.apyUSD.decimals);
  const spotIn = unitsToNumber(spotUnits, MONAD_TOKENS.apyUSD.decimals);

  try {
    const [size, spot] = await Promise.all([
      fetchMonadAggregatorQuote(MONAD_TOKENS.apyUSD.address, MONAD_TOKENS.apxUSD.address, sizeUnits),
      numAmount > spotSize
        ? fetchMonadAggregatorQuote(MONAD_TOKENS.apyUSD.address, MONAD_TOKENS.apxUSD.address, spotUnits)
        : Promise.resolve(null),
    ]);

    const price = size.outAmount / actualIn;
    const spotPrice = spot ? spot.outAmount / spotIn : price;
    if (!Number.isFinite(price) || price <= 0) throw new Error("Invalid Monad sell price");

    return {
      chain: "monad",
      chainLabel: "Monad",
      shortLabel: "MON",
      source: size.source,
      out: size.outAmount,
      price,
      spot: spotPrice,
      spotNote: `${size.source} ${Math.min(numAmount, spotSize)} apyUSD quote`,
      impact: priceImpact(price, spotPrice),
      gasUsd: Number.isFinite(size.gasUsd) ? size.gasUsd : 0,
      gasNote: "Monad tx fee (≈ $0)",
      isFallback: false,
    };
  } catch (err) {
    const spot = await fetchMonadDexScreenerSpot();
    return {
      chain: "monad",
      chainLabel: "Monad",
      shortLabel: "MON",
      source: `DexScreener (${spot.dex})`,
      out: actualIn * spot.price,
      price: spot.price,
      spot: spot.price,
      spotNote: "DexScreener Monad pool price",
      impact: NaN,
      gasUsd: NaN,
      gasNote: "n/a",
      fallback: err.message,
      isFallback: true,
    };
  }
}
