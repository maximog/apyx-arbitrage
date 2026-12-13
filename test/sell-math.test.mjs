import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CURVE as C, claimFee, unlockFeeCost, lostYield, unlockCost, dexCost, priceImpact, schedule, optimalDay, breakeven, apyFromSharePrice, dexWithYield, unlockVsDexReinvested, breakevenReinvested, firstColTags, dexEquivalentCost, feeImpliedApy, feeImpliedApr, feeImpliedLimit, feeImpliedSchedule, feeImpliedCrossing, pickBestBuyChain, pickBestSellChain } from "../public/sell-math.js";
import { toSolUnits } from "../public/solana.js";
import { toMonadUnits } from "../public/monad.js";

const near = (a, b, eps = 1e-10) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);
const u = 0.001;

test("claim fee follows the on-chain curve", () => {
  near(claimFee(C, 0), 0.025);
  near(claimFee(C, 3), 0.025);
  near(claimFee(C, 20), 0);
  near(claimFee(C, 30), 0);
  near(claimFee(C, 11.5), 0.025 - 0.025 * Math.pow(0.5, 0.75));
});

test("unlock fee cost = 1 − (1 − c)/(1 + u)", () => {
  near(unlockFeeCost(C, u, 20), 1 - 1 / 1.001);
  near(unlockFeeCost(C, u, 3), 1 - 0.975 / 1.001);
  near(unlockFeeCost(C, 0, 3), 0.025);
});

test("lost yield compounds the APY over t days", () => {
  near(lostYield(0, 10), 0);
  near(lostYield(0.14, 365), 0.14);
  near(lostYield(0.14, 20), Math.pow(1.14, 20 / 365) - 1);
  assert.ok(lostYield(0.14, 20) < 0.14 * 20 / 365); // compounding < simple for t < 1y
  near(unlockCost(C, u, 0.14, 20), 1 - 1 / 1.001 + Math.pow(1.14, 20 / 365) - 1);
});

test("DEX cost and price impact", () => {
  near(dexCost(14270.94, 10000, 1.450965), 1 - 14270.94 / 14509.65);
  near(dexCost(1450.965, 1000, 1.450965), 0);
  near(priceImpact(1.427, 1.4272), 1 - 1.427 / 1.4272);
});

test("schedule rows (days 3..20) in apxUSD", () => {
  const rows = schedule(C, u, 0.14, 0.0164, 10000);
  assert.equal(rows.length, 18);
  assert.equal(rows[0].t, 3); assert.equal(rows.at(-1).t, 20);
  const r = rows.at(-1);
  near(r.received, 10000 / 1.001, 1e-6);
  near(r.costApx, 10000 * r.total, 1e-6);
  near(r.vsDex, r.total - 0.0164);
});

test("optimal day: day 20 at 14% APY, earlier at extreme APY", () => {
  const o = optimalDay(C, u, 0.14);
  near(o.t, 20, 1e-6); assert.equal(o.day, 20);
  assert.ok(optimalDay(C, u, 3).day < 20); // 300% APY: waiting costs more than the fee saved
});

test("breakeven vs DEX", () => {
  const dex = 0.0164;
  const b = breakeven(C, u, 0.14, dex);
  assert.ok(b.from > 3 && b.from < 20);
  near(unlockCost(C, u, 0.14, b.from), dex, 1e-9);
  assert.equal(b.to, 20);
  assert.equal(b.firstDay, Math.ceil(b.from));
  assert.equal(breakeven(C, u, 0.14, 0.001).never, true); // DEX cheaper than every unlock day
  assert.equal(breakeven(C, u, 0.14, 0.05).always, true); // unlock cheaper on every day
});

test("APY from share price", () => {
  near(apyFromSharePrice(1.14, 1, 365 * 86400), 0.14);
  near(apyFromSharePrice(1, 1, 86400), 0);
});

test("DEX + yield: proceeds compound at the lost-yield APY", () => {
  near(dexWithYield(14000, 0.14, 0), 14000);
  near(dexWithYield(14000, 0.14, 365), 14000 * 1.14, 1e-8);
  near(dexWithYield(14000, 0.14, 10), 14000 * (1 + lostYield(0.14, 10)), 1e-9);
  near(dexWithYield(14000, 0.14, 20), 14000 * Math.pow(1.14, 20 / 365), 1e-9);
  // Δ = unlock net − DEX with yield, per unit of gross value
  const dex = 0.0164, t = 10;
  near(unlockVsDexReinvested(C, u, 0.14, dex, t), (1 - claimFee(C, t)) / (1 + u) - (1 - dex) * Math.pow(1.14, t / 365));
  // with no yield the reinvested comparison equals the plain cost comparison
  near(unlockVsDexReinvested(C, u, 0, dex, t), dex - unlockCost(C, u, 0, t));
  const r = schedule(C, u, 0.14, dex, 10000).find((x) => x.t === 20);
  near(r.dexYield, 10000 * (1 - dex) * Math.pow(1.14, 20 / 365), 1e-8);
  near(r.deltaReinv, r.received - r.dexYield, 1e-8);
});

test("breakeven with DEX proceeds reinvested", () => {
  const dex = 0.0164, b0 = breakeven(C, u, 0.14, dex), b = breakevenReinvested(C, u, 0.14, dex);
  near(unlockVsDexReinvested(C, u, 0.14, dex, b.from), 0, 1e-9);
  assert.ok(b.from <= b0.from); // the yield is earned on the smaller DEX proceeds (1 − dex), so the unlock wins slightly earlier
  assert.ok(b0.from - b.from < 0.5);
  assert.equal(b.to, 20);
  near(breakevenReinvested(C, u, 0, dex).from, breakeven(C, u, 0, dex).from, 1e-6); // identical without yield
  assert.equal(breakevenReinvested(C, u, 0.14, 0.001).never, true);
  assert.equal(breakevenReinvested(C, u, 0.14, 0.05).always, true);
});

test("opportunity yield drives DEX + yield and vs DEX, not the lost yield", () => {
  const dex = 0.0164, base = schedule(C, u, 0.14, dex, 10000), opp8 = schedule(C, u, 0.14, dex, 10000, 0.08);
  // default oppApy = apy: identical to the single-APY schedule
  assert.deepEqual(schedule(C, u, 0.14, dex, 10000, 0.14), base);
  for (let i = 0; i < base.length; i++) {
    const a = base[i], b = opp8[i];
    near(b.lostYield, a.lostYield); near(b.total, a.total); near(b.costApx, a.costApx); near(b.received, a.received); near(b.vsDex, a.vsDex);
    near(b.dexYield, 10000 * (1 - dex) * Math.pow(1.08, a.t / 365), 1e-8);
    assert.ok(b.dexYield < a.dexYield);
    near(b.deltaReinv, b.received - b.dexYield, 1e-8);
    assert.ok(b.deltaReinv > a.deltaReinv); // a lower opportunity yield makes the unlock relatively better
  }
  // the reinvested breakeven moves with the opportunity yield; the cost breakeven and optimal day do not depend on it
  assert.ok(breakevenReinvested(C, u, 0.08, dex).from < breakevenReinvested(C, u, 0.14, dex).from);
});

test("apyUSD APY drives the lost yield, not DEX + yield or vs DEX", () => {
  const dex = 0.0164, a = schedule(C, u, 0.14, dex, 10000, 0.08), b = schedule(C, u, 0.25, dex, 10000, 0.08);
  for (let i = 0; i < a.length; i++) {
    near(a[i].dexYield, b[i].dexYield); near(a[i].deltaReinv, b[i].deltaReinv);
    assert.ok(b[i].lostYield > a[i].lostYield);
    near(b[i].lostYield, lostYield(0.25, b[i].t));
  }
});

test("single breakeven: 'unlock ahead' tag in the first column on the right day, moves with the opportunity yield", () => {
  const dex = 0.0164;
  for (const opp of [0, 0.08, 0.14, 0.30]) {
    const b = breakevenReinvested(C, u, opp, dex);
    const rows = schedule(C, u, 0.14, dex, 10000, opp);
    const first = rows.find((r) => r.deltaReinv >= 0);
    assert.equal(b.firstDay, first ? first.t : null); // tag day = first row where unlock ≥ DEX + yield
    if (first) assert.ok(rows.find((r) => r.t === first.t - 1)?.deltaReinv < 0 || first.t === C.tMin);
    for (const r of rows) {
      const tags = firstColTags(r.t, 20, b.firstDay).map((g) => g.text);
      assert.equal(tags.includes("unlock ahead"), r.t === b.firstDay);
      assert.ok(!tags.includes("breakeven")); // the old cost-based tag no longer exists
    }
  }
  const days = [0, 0.08, 0.14, 0.30].map((o) => breakevenReinvested(C, u, o, dex).firstDay);
  assert.deepEqual(days, [...days].sort((a, b) => a - b)); // higher opportunity yield → later (or equal) unlock-ahead day
  assert.ok(days[0] < days[3]);
  // independent of the apyUSD APY
  assert.deepEqual(schedule(C, u, 0.05, dex, 1, 0.08).map((r) => r.deltaReinv >= 0), schedule(C, u, 0.30, dex, 1, 0.08).map((r) => r.deltaReinv >= 0));
  assert.deepEqual(firstColTags(20, 20, null).map((g) => g.text), ["optimal"]);
});

test("chart DEX threshold crosses the unlock-total curve exactly at the unlock-ahead day", () => {
  const dex = 0.0164;
  for (const [apy, opp] of [[0.14, 0.14], [0.14, 0.08], [0.05, 0.30], [0.30, 0]]) {
    const b = breakevenReinvested(C, u, opp, dex);
    if (b.never || b.always) continue;
    near(unlockCost(C, u, apy, b.from), dexEquivalentCost(apy, opp, dex, b.from), 1e-9);
  }
  near(dexEquivalentCost(0.14, 0.14, dex, 0), dex);
});

test("implied APY and APR of paying the claim fee early vs waiting until fee floor", () => {
  // Day 3 (17d remaining, 2.5% fee): (1 / 0.975)^(365/17) - 1 ≈ 72.18% APY, APR ≈ 55.08%
  near(feeImpliedApy(C, 3), Math.pow(1 / 0.975, 365 / 17) - 1);
  near(feeImpliedApr(C, 3), (0.025 / 0.975) * (365 / 17));
  assert.ok(Math.abs(feeImpliedApy(C, 3) - 0.7218) < 0.001);
  assert.ok(Math.abs(feeImpliedApr(C, 3) - 0.5508) < 0.001);
  // Day 10 and day 19.5 (12h left)
  assert.ok(Math.abs(feeImpliedApy(C, 10) - 0.5620) < 0.001);
  assert.ok(Math.abs(feeImpliedApy(C, 19.5) - 0.4981) < 0.001);
  // Fundamental compounding identity: (1 - c(t)) * (1 + apy)^((tMax - t)/365) === 1 - minFee
  for (const t of [3, 3.5, 5, 10, 15, 19.5]) {
    const apy = feeImpliedApy(C, t);
    near((1 - claimFee(C, t)) * Math.pow(1 + apy, (C.tMax - t) / 365), 1 - C.minFee, 1e-12);
  }
});

test("implied APY analytical limit at t -> tMax matches numerical limit across curves", () => {
  for (const curve of [C, { ...C, k: 1 }, { ...C, k: 2 }, { ...C, minFee: 0.005, k: 0.75 }]) {
    const lim = feeImpliedLimit(curve);
    const eps = 1e-4;
    near(feeImpliedApy(curve, curve.tMax - eps), lim.apy, 1e-3);
    near(feeImpliedApr(curve, curve.tMax - eps), lim.apr, 1e-3);
    near(feeImpliedApy(curve, curve.tMax), lim.apy, 1e-12);
  }
  const zeroCurve = { ...C, maxFee: 0.005, minFee: 0.005 };
  assert.deepEqual(feeImpliedLimit(zeroCurve), { apr: 0, apy: 0 });
  assert.equal(feeImpliedApy(zeroCurve, 10), 0);
  assert.equal(feeImpliedApr(zeroCurve, 10), 0);
});

test("implied APY 12h and 24h schedules and feeSavedApx", () => {
  const s12 = feeImpliedSchedule(C, 0.5, 10000);
  assert.equal(s12.length, 35); // days 3.0..19.5 (34 rows) + limit row 20.0
  assert.equal(s12[0].t, 3);
  assert.equal(s12[1].t, 3.5);
  assert.equal(s12[1].remaining, 16.5);
  near(s12[0].feeSavedApx, 250);
  assert.equal(s12.at(-1).t, 20);
  assert.equal(s12.at(-1).isLimit, true);
  assert.equal(s12.at(-1).feeSavedApx, 0);

  const s24 = feeImpliedSchedule(C, 1, 10000);
  assert.equal(s24.length, 18); // days 3..19 (17 rows) + limit row 20
  assert.equal(s24[0].t, 3);
  assert.equal(s24[1].t, 4);
  assert.equal(s24.at(-1).t, 20);
  assert.equal(s24.at(-1).isLimit, true);
});

test("feeImpliedCrossing finds where target APY beats waiting for fee floor", () => {
  assert.equal(feeImpliedCrossing(C, 0.14).never, true);
  assert.equal(feeImpliedCrossing(C, 0.80).always, true);
  const c60 = feeImpliedCrossing(C, 0.60);
  assert.equal(c60.never, false);
  assert.equal(c60.always, false);
  assert.ok(c60.from > 6 && c60.from < 7.5);
  near(feeImpliedApy(C, c60.from), 0.60, 1e-8);
  assert.equal(c60.to, 20);
});

test("pickBestBuyChain picks lower apxUSD-per-apyUSD price and prefers live over spot fallback", () => {
  const eth = { chain: "ethereum", price: 1.4576, isFallback: false };
  const sol = { chain: "solana", price: 1.4519, isFallback: false };
  const p1 = pickBestBuyChain(eth, sol);
  assert.equal(p1.bestChain, "solana");
  assert.equal(p1.other.chain, "ethereum");

  const ethBetter = { chain: "ethereum", price: 1.448, isFallback: false };
  const p2 = pickBestBuyChain(ethBetter, sol);
  assert.equal(p2.bestChain, "ethereum");
  assert.equal(p2.other.chain, "solana");

  // Tie defaults to Ethereum
  const solTie = { chain: "solana", price: 1.448, isFallback: false };
  assert.equal(pickBestBuyChain(ethBetter, solTie).bestChain, "ethereum");

  // Live quote beats spot fallback even if spot price looks better
  const solSpot = { chain: "solana", price: 1.440, isFallback: true };
  assert.equal(pickBestBuyChain(eth, solSpot).bestChain, "ethereum");

  // Both fallbacks: better price wins
  const ethSpot = { chain: "ethereum", price: 1.450, isFallback: true };
  assert.equal(pickBestBuyChain(ethSpot, solSpot).bestChain, "solana");

  // Single chain available or neither valid
  assert.equal(pickBestBuyChain(null, sol).bestChain, "solana");
  assert.equal(pickBestBuyChain(eth, { chain: "solana", price: NaN }).bestChain, "ethereum");
  assert.equal(pickBestBuyChain(null, null), null);
});

test("pickBestSellChain picks higher apxUSD-per-apyUSD price and prefers live over spot fallback", () => {
  const eth = { chain: "ethereum", price: 1.4496, isFallback: false };
  const sol = { chain: "solana", price: 1.4444, isFallback: false };
  const p1 = pickBestSellChain(eth, sol);
  assert.equal(p1.bestChain, "ethereum");
  assert.equal(p1.other.chain, "solana");

  const solBetter = { chain: "solana", price: 1.453, isFallback: false };
  const p2 = pickBestSellChain(eth, solBetter);
  assert.equal(p2.bestChain, "solana");
  assert.equal(p2.other.chain, "ethereum");

  // Tie defaults to Ethereum
  assert.equal(pickBestSellChain(eth, { chain: "solana", price: 1.4496, isFallback: false }).bestChain, "ethereum");

  // Live quote beats spot fallback even if spot price is higher
  const solSpot = { chain: "solana", price: 1.460, isFallback: true };
  assert.equal(pickBestSellChain(eth, solSpot).bestChain, "ethereum");

  // Both fallbacks: higher price wins
  const ethSpot = { chain: "ethereum", price: 1.450, isFallback: true };
  assert.equal(pickBestSellChain(ethSpot, solSpot).bestChain, "solana");

  // Single chain available or neither valid
  assert.equal(pickBestSellChain(null, sol).bestChain, "solana");
  assert.equal(pickBestSellChain(eth, { chain: "solana", price: 0 }).bestChain, "ethereum");
  assert.equal(pickBestSellChain(null, null), null);
});

test("toSolUnits converts 6-decimal amounts cleanly and rejects invalid inputs", () => {
  assert.equal(toSolUnits(10000), "10000000000");
  assert.equal(toSolUnits("10,532.123456"), "10532123456");
  assert.equal(toSolUnits("1.123456789"), "1123456");
  assert.equal(toSolUnits("1e4"), "10000000000");
  assert.throws(() => toSolUnits("0"));
  assert.throws(() => toSolUnits("-5"));
  assert.throws(() => toSolUnits("abc"));
  assert.throws(() => toSolUnits(""));
});

test("pickBestBuyChain and pickBestSellChain support 3 chains (Ethereum, Solana, Monad)", () => {
  const eth = { chain: "ethereum", price: 1.457, isFallback: false };
  const sol = { chain: "solana", price: 1.452, isFallback: false };
  const monBestBuy = { chain: "monad", price: 1.439, isFallback: false };
  const buyMon = pickBestBuyChain([eth, sol, monBestBuy]);
  assert.equal(buyMon.bestChain, "monad");
  assert.equal(buyMon.other.chain, "solana");
  assert.equal(buyMon.chains.ethereum.price, 1.457);
  assert.equal(buyMon.chains.solana.price, 1.452);
  assert.equal(buyMon.chains.monad.price, 1.439);

  // Illiquid Monad loses to Solana on Buy and Ethereum on Sell
  const monIlliquidBuy = { chain: "monad", price: 10082.38, isFallback: false };
  const buySol = pickBestBuyChain([eth, sol, monIlliquidBuy]);
  assert.equal(buySol.bestChain, "solana");
  assert.equal(buySol.monad.price, 10082.38);

  const monBestSell = { chain: "monad", price: 1.465, isFallback: false };
  assert.equal(pickBestSellChain([eth, sol, monBestSell]).bestChain, "monad");

  const monIlliquidSell = { chain: "monad", price: 0.00867, isFallback: false };
  const sellEth = pickBestSellChain([eth, sol, monIlliquidSell]);
  assert.equal(sellEth.bestChain, "ethereum");
  assert.equal(sellEth.other.chain, "solana");

  // Live quote on any chain beats spot fallback on another
  const monSpot = { chain: "monad", price: 1.40, isFallback: true };
  assert.equal(pickBestBuyChain([eth, sol, monSpot]).bestChain, "solana");

  // Tie across all 3 preserves order (Ethereum first)
  const tieSol = { chain: "solana", price: 1.457, isFallback: false };
  const tieMon = { chain: "monad", price: 1.457, isFallback: false };
  assert.equal(pickBestBuyChain([eth, tieSol, tieMon]).bestChain, "ethereum");
});

test("toMonadUnits converts 18-decimal amounts cleanly and rejects invalid inputs", () => {
  assert.equal(toMonadUnits(10000), "10000000000000000000000");
  assert.equal(toMonadUnits("10,532.5"), "10532500000000000000000");
  assert.equal(toMonadUnits("1." + "1".repeat(20)), "1" + "1".repeat(18));
  assert.equal(toMonadUnits("1e3"), "1000000000000000000000");
  assert.throws(() => toMonadUnits("0"));
  assert.throws(() => toMonadUnits("-1"));
  assert.throws(() => toMonadUnits("bad"));
  assert.throws(() => toMonadUnits(""));
});
