import { priceImpact } from "./sell-math.js";

export const SOLANA_TOKENS = {
  apxUSD: {
    mint: "HAYQtfJEQ9DbDbaHEhxfGsWbSZ3ywthdsVB3PuB72DYe",
    decimals: 6,
  },
  apyUSD: {
    mint: "Ex8hKasfFCfj3yGuN5TyYRUjHePgVs3uYUJRT8geT7rv",
    decimals: 6,
  },
};

const JUPITER_ENDPOINTS = [
  "https://lite-api.jup.ag/swap/v1/quote",
  "https://api.jup.ag/swap/v1/quote",
];
const DEXSCREENER_SOL_URL = `https://api.dexscreener.com/latest/dex/tokens/${SOLANA_TOKENS.apyUSD.mint}`;
const QUOTE_TIMEOUT_MS = 10_000;

/**
 * Convert a human token amount into an integer base-unit string for SPL tokens.
 */
export function toSolUnits(amount, decimals = 6) {
  const raw = String(amount ?? "").trim().replace(/,/g, "");
  if (!raw) throw new Error("Invalid Solana amount");

  let normalized = raw;
  if (/^[+-]?\d+(\.\d+)?[eE][+-]?\d+$/.test(raw)) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) throw new Error("Invalid Solana amount");
    normalized = num.toFixed(decimals);
  }

  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new Error("Invalid Solana amount");
  }

  const [whole, frac = ""] = normalized.split(".");
  const paddedFrac = (frac + "0".repeat(decimals)).slice(0, decimals);
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(paddedFrac || "0");
  if (units <= 0n) throw new Error("Solana amount must be positive");
  return units.toString();
}

export function jupiterSwapLink(direction = "buy") {
  const apx = SOLANA_TOKENS.apxUSD.mint;
  const apy = SOLANA_TOKENS.apyUSD.mint;
  return direction === "sell"
    ? `https://jup.ag/swap/${apy}-${apx}`
    : `https://jup.ag/swap/${apx}-${apy}`;
}

async function fetchJsonWithTimeout(url, timeoutMs = QUOTE_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 140)}`);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJupiterQuote(inputMint, outputMint, amountUnits) {
  let lastError;
  for (const endpoint of JUPITER_ENDPOINTS) {
    try {
      const url = new URL(endpoint);
      url.searchParams.set("inputMint", inputMint);
      url.searchParams.set("outputMint", outputMint);
      url.searchParams.set("amount", String(amountUnits));

      const data = await fetchJsonWithTimeout(url.toString());
      const inRaw = data?.inAmount;
      const outRaw = data?.outAmount;
      if (!inRaw || !outRaw) throw new Error("Jupiter returned no route");

      const inUnits = BigInt(inRaw);
      const outUnits = BigInt(outRaw);
      if (inUnits <= 0n || outUnits <= 0n) throw new Error("Jupiter returned zero amount");

      const labels = [...new Set(
        (data?.routePlan || [])
          .map((leg) => leg?.swapInfo?.label)
          .filter(Boolean),
      )];

      return {
        inAmount: Number(inUnits) / 10 ** SOLANA_TOKENS.apxUSD.decimals,
        outAmount: Number(outUnits) / 10 ** SOLANA_TOKENS.apyUSD.decimals,
        routeLabel: labels.join(" + "),
        priceImpactPct: Number(data?.priceImpactPct),
      };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("Jupiter quote failed");
}

export async function fetchSolanaDexScreenerSpot() {
  const payload = await fetchJsonWithTimeout(DEXSCREENER_SOL_URL);
  const apx = SOLANA_TOKENS.apxUSD.mint;
  const apy = SOLANA_TOKENS.apyUSD.mint;
  const candidates = [];

  for (const pair of payload?.pairs || []) {
    if (pair?.chainId !== "solana") continue;
    const base = pair?.baseToken?.address;
    const quote = pair?.quoteToken?.address;
    const native = Number(pair?.priceNative);
    if (!Number.isFinite(native) || native <= 0) continue;

    if (base === apy && quote === apx) {
      candidates.push({ price: native, dex: pair.dexId || "pool", liq: pair.liquidity?.usd || 0 });
    } else if (base === apx && quote === apy) {
      candidates.push({ price: 1 / native, dex: pair.dexId || "pool", liq: pair.liquidity?.usd || 0 });
    }
  }

  if (!candidates.length) throw new Error("DexScreener Solana: no apyUSD/apxUSD pair");
  candidates.sort((a, b) => b.liq - a.liq);
  return candidates[0];
}

function formatSizeNum(value) {
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export async function fetchSolanaBuyQuote(amountApx) {
  const units = toSolUnits(amountApx, SOLANA_TOKENS.apxUSD.decimals);
  try {
    const q = await fetchJupiterQuote(SOLANA_TOKENS.apxUSD.mint, SOLANA_TOKENS.apyUSD.mint, units);
    const price = q.inAmount / q.outAmount;
    if (!Number.isFinite(price) || price <= 0) throw new Error("Invalid Jupiter buy price");
    return {
      chain: "solana",
      chainLabel: "Solana",
      shortLabel: "SOL",
      out: q.outAmount,
      price,
      source: q.routeLabel ? `Jupiter (${q.routeLabel})` : "Jupiter quote",
      isFallback: false,
      size: `${formatSizeNum(q.inAmount)} apxUSD → apyUSD (top input)`,
      detail: "Includes price impact for the input amount",
    };
  } catch (err) {
    const spot = await fetchSolanaDexScreenerSpot();
    return {
      chain: "solana",
      chainLabel: "Solana",
      shortLabel: "SOL",
      out: Number(amountApx) / spot.price,
      price: spot.price,
      source: `DexScreener · ${spot.dex} pool`,
      isFallback: true,
      size: "Spot (no size)",
      detail: "Spot price of the deepest Solana apyUSD/apxUSD pool (Jupiter quote unavailable)",
      fallback: err.message,
    };
  }
}

export async function fetchSolanaSellQuote(amountApy, spotSize = 100) {
  const numAmount = Number(amountApy);
  const sizeUnits = toSolUnits(amountApy, SOLANA_TOKENS.apyUSD.decimals);
  const spotUnits = toSolUnits(spotSize, SOLANA_TOKENS.apyUSD.decimals);

  try {
    const [size, spot] = await Promise.all([
      fetchJupiterQuote(SOLANA_TOKENS.apyUSD.mint, SOLANA_TOKENS.apxUSD.mint, sizeUnits),
      numAmount > spotSize
        ? fetchJupiterQuote(SOLANA_TOKENS.apyUSD.mint, SOLANA_TOKENS.apxUSD.mint, spotUnits)
        : Promise.resolve(null),
    ]);

    const ref = spot || size;
    const price = size.outAmount / size.inAmount;
    const spotPrice = ref.outAmount / ref.inAmount;
    if (!Number.isFinite(price) || price <= 0) throw new Error("Invalid Jupiter sell price");

    return {
      chain: "solana",
      chainLabel: "Solana",
      shortLabel: "SOL",
      source: size.routeLabel ? `Jupiter (${size.routeLabel})` : "Jupiter",
      out: size.outAmount,
      price,
      spot: spotPrice,
      spotNote: `Jupiter ${Math.min(numAmount, spotSize)} apyUSD quote`,
      impact: priceImpact(price, spotPrice),
      gasUsd: 0,
      gasNote: "Solana tx fee (≈ $0)",
      isFallback: false,
    };
  } catch (err) {
    const spot = await fetchSolanaDexScreenerSpot();
    return {
      chain: "solana",
      chainLabel: "Solana",
      shortLabel: "SOL",
      source: `DexScreener (${spot.dex})`,
      out: numAmount * spot.price,
      price: spot.price,
      spot: spot.price,
      spotNote: "DexScreener Solana pool price",
      impact: NaN,
      gasUsd: NaN,
      gasNote: "n/a",
      fallback: err.message,
      isFallback: true,
    };
  }
}
