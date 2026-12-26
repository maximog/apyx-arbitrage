import test from "node:test";
import assert from "node:assert/strict";
import {
  aprToApy,
  apyToApr,
  irmBorrowApr,
  simulateIrmPath,
  unlockImpliedRate,
  compareEarlyUnlockVsWait,
  buildArbLadder,
  optimalArbSplit,
  kaminoMarginalRate,
  kaminoLiquidationMetrics,
  compareSellDexVsUnlock,
} from "../public/debt-math.js";

const approx = (a, b, eps = 1e-4, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ""} expected ${b}, got ${a}`);

test("Morpho AdaptiveCurveIRM matches live apyUSD/apxUSD reading", () => {
  const util = 15596788.34 / 16454195.0; // 94.789%
  const apr = irmBorrowApr(util, 2910260122);
  const apy = aprToApy(apr);
  approx(apy, 0.2506, 0.001, "borrow APY");
  approx(apyToApr(apy), apr, 1e-9, "roundtrip");
});

test("AdaptiveCurveIRM drift increases cost over 5 days above 90% util", () => {
  const sim = simulateIrmPath({
    debt: 236620.51,
    mSupply: 16454195,
    mBorrow: 15596788.34,
    rateAtTargetPerSec: 2910260122,
    days: 5,
  });
  assert.ok(sim.endApr > sim.startApr, "rate must drift up above 90% util");
  approx(sim.cost, 857.65, 5, "5-day cost");
});

test("unlockImpliedRate matches 0.57% over 5 days", () => {
  const r = unlockImpliedRate(0.0057, 5);
  approx(r.apr, 0.4161, 0.001, "implied APR");
  approx(r.apy, 0.5178, 0.002, "implied APY");
});

test("compareEarlyUnlockVsWait reproduces apyUSD/apxUSD negative net", () => {
  const res = compareEarlyUnlockVsWait({
    grossAmount: 50000,
    feeRatio: 0.0057,
    daysRemaining: 5,
    userDebt: 236620.51,
    mSupply: 16454195,
    mBorrow: 15596788.34,
    rateAtTargetPerSec: 2910260122,
  });
  approx(res.feeAmount, 285, 0.1, "fee");
  assert.ok(res.netStatic < -100, "static net should be strongly negative");
  assert.ok(res.netDynamic < 0, "dynamic net should still be negative");
});

test("buildArbLadder computes marginal APY per tranche and optimalArbSplit selects winning tranches", () => {
  // Construct 3 cumulative quotes giving ~32.9%, ~29.1%, ~25.1% marginal APYs at grossRate=1.48, vaultFee=0.001, minFee=0, holdDays=20
  const grossRate = 1.48;
  const f = (apy) => (Math.pow(1 + apy, 20 / 365) - 1 + 1) * 1.001;
  const o1 = (50000 * f(0.329)) / grossRate;
  const o2 = o1 + (50000 * f(0.291)) / grossRate;
  const o3 = o2 + (50000 * f(0.251)) / grossRate;
  const ladder = buildArbLadder({
    quotes: [
      { size: 50000, apyOut: o1 },
      { size: 100000, apyOut: o2 },
      { size: 150000, apyOut: o3 },
    ],
    grossRate,
    vaultFee: 0.001,
    holdDays: 20,
  });
  assert.equal(ladder.length, 3);
  approx(ladder[0].marginalApy, 0.329, 0.002, "tranche 1");
  approx(ladder[1].marginalApy, 0.291, 0.002, "tranche 2");
  approx(ladder[2].marginalApy, 0.251, 0.002, "tranche 3");

  const split = optimalArbSplit(ladder, 0.281);
  assert.equal(split.arbAmount, 100000);
  assert.equal(split.repayAmount, 50000);
});

test("kaminoMarginalRate includes rate bump on existing debt", () => {
  const res = kaminoMarginalRate({
    existingDebt: 53598.8,
    existingApy: 0.07460827566877137,
    addDebt: 20000,
    newApy: 0.0875,
  });
  approx(res.incrementalCostYr, 2440.98, 2, "incremental cost/yr");
  approx(res.effectiveMarginalApy, 0.122, 0.001, "effective marginal APY");
});

test("kaminoLiquidationMetrics distinguishes solo apyUSD drop vs shared Apyx depeg", () => {
  const m = kaminoLiquidationMetrics({
    collUsd: 168447.43,
    apxDebtUsd: 72643.0,
    usdcDebtUsd: 28449.58,
    liqLtv: 0.75,
    maxLtv: 0.7,
    apyUsdPrice: 1.4309,
  });
  approx(m.ltv, 0.6001, 0.002, "LTV");
  approx(m.hf, 1.2497, 0.005, "HF");
  approx(m.soloDropPct, 0.1998, 0.005, "solo drop");
  assert.ok(m.bothDropPct > m.soloDropPct * 2, "shared depeg buffer should be much larger than solo");
});

test("compareSellDexVsUnlock finds exact break-even DEX rate", () => {
  const res = compareSellDexVsUnlock({
    apyAmount: 125653,
    oracleRate: 1.48012,
    dexRate: 1.4491,
    borrowApr: 0.212,
    days: 20,
  });
  assert.ok(res.netDexVsUnlock < 0, "1.4491 loses to 20d unlock");
  approx(res.breakEvenRate, 1.4629, 0.002, "break-even rate");
});
