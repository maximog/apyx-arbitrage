// Pure math helpers for the "Debt & Unlocks" tab.
// No DOM, no network: imported by debt.js and test/debt-math.test.mjs.
// All rates are fractions (0.25 = 25%), times are days.

import { unlockFeeCost, DEFAULT_CURVE, DEFAULT_VAULT_FEE } from "./sell-math.js";

export const SEC_PER_YEAR = 365 * 24 * 3600;
export const TARGET_UTIL = 0.9;
export const CURVE_STEEPNESS = 4.0;
export const ADJ_SPEED = 50.0; // Morpho AdaptiveCurveIRM speed (per year)

export const aprToApy = (apr) => Math.exp(apr) - 1;
export const apyToApr = (apy) => (apy <= -1 ? -Infinity : Math.log(1 + apy));

export function irmError(util) {
  if (util > TARGET_UTIL) return (util - TARGET_UTIL) / (1 - TARGET_UTIL);
  return (util - TARGET_UTIL) / TARGET_UTIL;
}

export function irmCurve(util) {
  const e = irmError(util);
  if (util > TARGET_UTIL) return (CURVE_STEEPNESS - 1) * e + 1;
  return (1 - 1 / CURVE_STEEPNESS) * e + 1;
}

// rateAtTargetPerSec is the raw uint256 from Morpho API scaled by 1e18.
export function irmBorrowApr(util, rateAtTargetPerSec) {
  const r = Number(rateAtTargetPerSec) / 1e18;
  return r * irmCurve(util) * SEC_PER_YEAR;
}

// Simulates cumulative borrow interest (in loan token units) and ending APR over `days`
// under AdaptiveCurveIRM drift assuming utilization stays constant.
export function simulateIrmPath({ debt, mSupply, mBorrow, rateAtTargetPerSec, days, steps = 400 }) {
  if (debt <= 0 || days <= 0 || mSupply <= 0) {
    const apr = mSupply > 0 ? irmBorrowApr(mBorrow / mSupply, rateAtTargetPerSec) : 0;
    return { cost: 0, startApr: apr, endApr: apr, avgApr: apr, endRateAtTarget: Number(rateAtTargetPerSec) };
  }
  const u = mBorrow / mSupply;
  const e = irmError(u);
  const c = irmCurve(u);
  const dtYears = days / 365 / steps;
  let r = Number(rateAtTargetPerSec) / 1e18;
  const startApr = r * c * SEC_PER_YEAR;
  let cost = 0;
  for (let i = 0; i < steps; i++) {
    const apr = r * c * SEC_PER_YEAR;
    cost += debt * apr * dtYears;
    r *= Math.exp(ADJ_SPEED * e * dtYears);
  }
  const endApr = r * c * SEC_PER_YEAR;
  const avgApr = cost / (debt * (days / 365));
  return { cost, startApr, endApr, avgApr, endRateAtTarget: r * 1e18 };
}

// Annualized hurdle rate of paying `feeRatio` (e.g. 0.0057 = 0.57%) to unlock `daysRemaining` early.
export function unlockImpliedRate(feeRatio, daysRemaining) {
  if (!(daysRemaining > 0) || !(feeRatio > 0) || feeRatio >= 1) return { apr: 0, apy: 0 };
  const apr = feeRatio * (365 / daysRemaining);
  const apy = Math.pow(1 / (1 - feeRatio), 365 / daysRemaining) - 1;
  return { apr, apy };
}

// Compare waiting `daysRemaining` vs paying `feeRatio` on `grossAmount` today and repaying net proceeds.
export function compareEarlyUnlockVsWait({
  grossAmount,
  feeRatio,
  daysRemaining,
  userDebt,
  mSupply,
  mBorrow,
  rateAtTargetPerSec,
}) {
  const feeAmount = grossAmount * feeRatio;
  const netRepay = Math.max(0, grossAmount - feeAmount);
  const implied = unlockImpliedRate(feeRatio, daysRemaining);
  const u0 = mSupply > 0 ? mBorrow / mSupply : 0;
  const u1 = mSupply > 0 ? Math.max(0, mBorrow - netRepay) / mSupply : 0;
  const apr0 = irmBorrowApr(u0, rateAtTargetPerSec);
  const apr1 = irmBorrowApr(u1, rateAtTargetPerSec);

  const directStatic = netRepay * apr0 * (daysRemaining / 365);
  const remDebt = Math.max(0, userDebt - netRepay);
  const indirectStatic = remDebt * (apr0 - apr1) * (daysRemaining / 365);
  const savingStatic = directStatic + indirectStatic;

  const waitDyn = simulateIrmPath({ debt: userDebt, mSupply, mBorrow, rateAtTargetPerSec, days: daysRemaining });
  const repayDyn = simulateIrmPath({ debt: remDebt, mSupply, mBorrow: Math.max(0, mBorrow - netRepay), rateAtTargetPerSec, days: daysRemaining });
  const savingDynamic = waitDyn.cost - repayDyn.cost;

  const dailySavingStatic = daysRemaining > 0 ? savingStatic / daysRemaining : 0;
  const breakEvenDaysStatic = dailySavingStatic > 0 ? feeAmount / dailySavingStatic : Infinity;
  const breakEvenAprFixedFee = daysRemaining > 0 ? feeRatio * (365 / daysRemaining) : Infinity;

  return {
    grossAmount,
    feeAmount,
    netRepay,
    impliedApr: implied.apr,
    impliedApy: implied.apy,
    utilBefore: u0,
    utilAfter: u1,
    aprBefore: apr0,
    aprAfter: apr1,
    savingStatic,
    netStatic: savingStatic - feeAmount,
    savingDynamic,
    netDynamic: savingDynamic - feeAmount,
    waitEndApr: waitDyn.endApr,
    repayEndApr: repayDyn.endApr,
    breakEvenDaysStatic,
    breakEvenAprFixedFee,
  };
}

// Build marginal tranche ladder from cumulative buy quotes:
// quotes = [{ size: 50000, apyOut: 34200 }, { size: 100000, apyOut: 68100 }, ...]
// sorted ascending by size (apxUSD spent).
export function buildArbLadder({ quotes, grossRate, curve = DEFAULT_CURVE, vaultFee = DEFAULT_VAULT_FEE, holdDays = curve.tMax }) {
  const sorted = [...quotes].filter((q) => q.size > 0 && q.apyOut > 0).sort((a, b) => a.size - b.size);
  const feeAtT = unlockFeeCost(curve, vaultFee, holdDays);
  const netRedeemFactor = 1 - feeAtT; // apxUSD received per 1 gross apxUSD value
  const tranches = [];
  let prevSize = 0;
  let prevOut = 0;
  for (const q of sorted) {
    const dSize = q.size - prevSize;
    const dOut = q.apyOut - prevOut;
    if (dSize <= 0 || dOut <= 0) continue;
    const marginalGross = dOut * grossRate;
    const marginalNetApx = marginalGross * netRedeemFactor;
    const marginalGain = marginalNetApx - dSize;
    const marginalReturn = marginalGain / dSize;
    const marginalApy = marginalReturn <= -1 ? -1 : Math.pow(1 + marginalReturn, 365 / holdDays) - 1;
    const blendedNetApx = q.apyOut * grossRate * netRedeemFactor;
    const blendedReturn = blendedNetApx / q.size - 1;
    const blendedApy = blendedReturn <= -1 ? -1 : Math.pow(1 + blendedReturn, 365 / holdDays) - 1;
    const marginalPrice = dSize / dOut;
    const marginalDiscount = 1 - marginalPrice / grossRate;
    tranches.push({
      from: prevSize,
      to: q.size,
      amount: dSize,
      apyOut: dOut,
      marginalDiscount,
      marginalGain,
      marginalReturn,
      marginalApy,
      blendedApy,
      blendedGain: blendedNetApx - q.size,
    });
    prevSize = q.size;
    prevOut = q.apyOut;
  }
  return tranches;
}

// Optimal allocation: send every tranche whose marginal APY exceeds `hurdleApy` to arb; the rest to repay.
export function optimalArbSplit(tranches, hurdleApy) {
  let arbAmount = 0;
  let repayAmount = 0;
  let arbGain = 0;
  for (const t of tranches) {
    if (t.marginalApy > hurdleApy) {
      arbAmount += t.amount;
      arbGain += t.marginalGain;
    } else {
      repayAmount += t.amount;
    }
  }
  return { arbAmount, repayAmount, arbGain, total: arbAmount + repayAmount };
}

// Effective marginal rate when borrowing `addDebt` bumps the rate on BOTH `existingDebt` and `addDebt`.
export function kaminoMarginalRate({ existingDebt, existingApy, addDebt, newApy }) {
  if (!(addDebt > 0)) return { incrementalCostYr: 0, effectiveMarginalApy: 0, oldCostYr: 0, newCostYr: 0 };
  const oldCostYr = existingDebt * existingApy;
  const newCostYr = (existingDebt + addDebt) * newApy;
  const incrementalCostYr = newCostYr - oldCostYr;
  const effectiveMarginalApy = incrementalCostYr / addDebt;
  return { oldCostYr, newCostYr, incrementalCostYr, effectiveMarginalApy };
}

// Liquidation metrics for Kamino position with both apxUSD and USDC debts.
export function kaminoLiquidationMetrics({ collUsd, apxDebtUsd, usdcDebtUsd, liqLtv = 0.75, maxLtv = 0.7, apyUsdPrice = 1 }) {
  const totalBorrowUsd = apxDebtUsd + usdcDebtUsd;
  const ltv = collUsd > 0 ? totalBorrowUsd / collUsd : 0;
  const liqLimit = collUsd * liqLtv;
  const borrowLimit = collUsd * maxLtv;
  const hf = totalBorrowUsd > 0 ? liqLimit / totalBorrowUsd : Infinity;
  const bufferUsd = liqLimit - totalBorrowUsd;
  const availBorrowUsd = borrowLimit - totalBorrowUsd;
  const soloDropPct = liqLimit > 0 ? Math.max(0, 1 - totalBorrowUsd / liqLimit) : 0;
  const apyAmt = apyUsdPrice > 0 ? collUsd / apyUsdPrice : 0;
  const soloLiqPrice = apyAmt > 0 ? totalBorrowUsd / (apyAmt * liqLtv) : 0;
  const denom = liqLimit - apxDebtUsd;
  const bothDropPct = denom > usdcDebtUsd ? 1 - usdcDebtUsd / denom : 0;
  return {
    collUsd,
    totalBorrowUsd,
    ltv,
    hf,
    liqLimit,
    borrowLimit,
    bufferUsd,
    availBorrowUsd,
    soloDropPct,
    soloLiqPrice,
    bothDropPct,
  };
}

// Head-to-head comparison: selling `apyAmount` on DEX today vs waiting `days` for full unlock at `oracleRate`.
export function compareSellDexVsUnlock({ apyAmount, oracleRate, dexRate, borrowApr, days = 20 }) {
  const oracleApx = apyAmount * oracleRate;
  const dexApx = apyAmount * dexRate;
  const dexDiscountApx = oracleApx - dexApx;
  const dexDiscountPct = oracleApx > 0 ? dexDiscountApx / oracleApx : 0;
  const borrowSaved = oracleApx * borrowApr * (days / 365);
  const netDexVsUnlock = borrowSaved - dexDiscountApx;
  const breakEvenRate = oracleRate * (1 - borrowApr * (days / 365));
  return {
    oracleApx,
    dexApx,
    dexDiscountApx,
    dexDiscountPct,
    borrowSaved,
    netDexVsUnlock,
    breakEvenRate,
  };
}
