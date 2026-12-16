import {
  GIB_HOURLY_ON_DEMAND,
  GIB_HOURLY_RESERVED,
  GIB_HOURLY_SPOT,
  LAMBDA_GB_SECOND_USD,
  LAMBDA_REQUEST_USD,
  VCPU_HOURLY_ON_DEMAND,
  VCPU_HOURLY_RESERVED,
  VCPU_HOURLY_SPOT,
} from "../pricing/catalog.js";
import type { CrossoverPoint, RoutingPlan, TierRouteAllocation } from "../types.js";

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export interface RouterOptions {
  rps: number;
  durationMs: number;
  memoryMb: number;
  reservedRpsCapacity?: number;
  maxSpotShare?: number;
  containerPodConcurrency?: number;
  vcpuPerPod?: number;
}

/**
 * Compute hourly unit cost for serverless FaaS at a given RPS, duration, and memory.
 */
export function serverlessHourlyCostUsd(rps: number, durationMs: number, memoryMb: number): number {
  if (rps <= 0) return 0;
  const reqPerHour = rps * 3600;
  const billedSec = Math.max(0.001, durationMs / 1000);
  const gbSec = reqPerHour * (memoryMb / 1024) * billedSec;
  return reqPerHour * LAMBDA_REQUEST_USD + gbSec * LAMBDA_GB_SECOND_USD;
}

/**
 * Compute hourly container compute cost (including 25% scheduling headroom) for a given tier.
 */
export function containerHourlyCostUsd(
  rps: number,
  durationMs: number,
  memoryMb: number,
  tier: "reserved" | "spot" | "on_demand",
  vcpuPerPod = 1.0,
  headroomFactor = 1.25,
): number {
  if (rps <= 0) return 0;
  const podRps = Math.max(1.0, 1000 / Math.max(5, durationMs));
  const podsNeeded = Math.max(1, Math.ceil((rps / podRps) * headroomFactor));
  const memGiB = podsNeeded * Math.max(0.25, memoryMb / 1024);
  const vcpu = podsNeeded * vcpuPerPod;

  if (tier === "reserved") return vcpu * VCPU_HOURLY_RESERVED + memGiB * GIB_HOURLY_RESERVED;
  if (tier === "spot") return vcpu * VCPU_HOURLY_SPOT + memGiB * GIB_HOURLY_SPOT;
  return vcpu * VCPU_HOURLY_ON_DEMAND + memGiB * GIB_HOURLY_ON_DEMAND;
}

/**
 * Trace Serverless (FaaS) vs Spot Container vs On-Demand Container cost crossover across RPS.
 */
export function computeServerlessContainerCrossover(
  durationMs = 120,
  memoryMb = 512,
  rpsPoints: number[] = [2, 5, 10, 20, 40, 80, 150, 300, 600],
): CrossoverPoint[] {
  return rpsPoints.map((rps) => {
    const faas = serverlessHourlyCostUsd(rps, durationMs, memoryMb);
    const spot = containerHourlyCostUsd(rps, durationMs, memoryMb, "spot");
    const od = containerHourlyCostUsd(rps, durationMs, memoryMb, "on_demand");
    let cheapestTier: CrossoverPoint["cheapestTier"] = "on_demand";
    if (faas <= spot && faas <= od) cheapestTier = "serverless_faas";
    else if (spot <= od) cheapestTier = "spot";

    return {
      rps,
      serverlessHourlyUsd: round4(faas),
      spotContainerHourlyUsd: round4(spot),
      onDemandContainerHourlyUsd: round4(od),
      cheapestTier,
    };
  });
}

/**
 * Route workload traffic across Reserved, Spot, On-Demand, and Serverless FaaS tiers
 * by comparing marginal $/1M requests while respecting Spot exposure limits.
 */
export function solveMultiTierRouting(opts: RouterOptions): RoutingPlan {
  const totalRps = Math.max(0, opts.rps);
  const reservedCap = Math.max(0, opts.reservedRpsCapacity ?? 0);
  const maxSpotShare = Math.min(0.95, Math.max(0, opts.maxSpotShare ?? 0.6));

  let remaining = totalRps;
  const rReserved = Math.min(remaining, reservedCap);
  remaining -= rReserved;

  const maxSpotRps = totalRps * maxSpotShare;
  // Marginal FaaS vs Spot vs On-Demand comparison at residual demand
  const faasResidualCost = serverlessHourlyCostUsd(remaining, opts.durationMs, opts.memoryMb);
  const spotResidualCost = containerHourlyCostUsd(Math.min(remaining, maxSpotRps), opts.durationMs, opts.memoryMb, "spot");
  const odResidualCost = containerHourlyCostUsd(remaining, opts.durationMs, opts.memoryMb, "on_demand");

  let rSpot = 0;
  let rOnDemand = 0;
  let rFaas = 0;

  if (remaining > 0) {
    // Low spiky tail (or very short duration) favors FaaS when FaaS beats discrete container minimum
    if (faasResidualCost < spotResidualCost && faasResidualCost <= odResidualCost) {
      rFaas = remaining;
    } else {
      rSpot = Math.min(remaining, maxSpotRps);
      const afterSpot = remaining - rSpot;
      if (afterSpot > 0) {
        const faasTail = serverlessHourlyCostUsd(afterSpot, opts.durationMs, opts.memoryMb);
        const odTail = containerHourlyCostUsd(afterSpot, opts.durationMs, opts.memoryMb, "on_demand");
        if (faasTail < odTail) {
          rFaas = afterSpot;
        } else {
          rOnDemand = afterSpot;
        }
      }
    }
  }

  const makeAlloc = (
    tier: TierRouteAllocation["tier"],
    routedRps: number,
    coldPenaltyMs: number,
  ): TierRouteAllocation => {
    const hourly =
      tier === "serverless_faas"
        ? serverlessHourlyCostUsd(routedRps, opts.durationMs, opts.memoryMb)
        : containerHourlyCostUsd(routedRps, opts.durationMs, opts.memoryMb, tier);
    const reqPerHour = routedRps * 3600;
    const perMillion = reqPerHour > 0 ? (hourly / reqPerHour) * 1_000_000 : 0;
    return {
      tier,
      routedRps: round2(routedRps),
      sharePct: totalRps > 0 ? round2((100 * routedRps) / totalRps) : 0,
      hourlyUsd: round4(hourly),
      marginalCostPerMillionReqUsd: round4(perMillion),
      expectedColdStartPenaltyMs: coldPenaltyMs,
    };
  };

  const allocations: TierRouteAllocation[] = [
    makeAlloc("reserved", rReserved, 0),
    makeAlloc("spot", rSpot, 12),
    makeAlloc("on_demand", rOnDemand, 8),
    makeAlloc("serverless_faas", rFaas, 85),
  ].filter((a) => a.routedRps > 0);

  const totalHourly = round4(allocations.reduce((s, a) => s + a.hourlyUsd, 0));
  const allFaasHourly = round4(serverlessHourlyCostUsd(totalRps, opts.durationMs, opts.memoryMb));
  const allOdHourly = round4(containerHourlyCostUsd(totalRps, opts.durationMs, opts.memoryMb, "on_demand"));
  const totalReqPerHr = Math.max(1, totalRps * 3600);

  return {
    totalRps,
    durationMs: opts.durationMs,
    memoryMb: opts.memoryMb,
    totalHourlyUsd: totalHourly,
    blendedCostPerMillionReqUsd: round4((totalHourly / totalReqPerHr) * 1_000_000),
    allServerlessHourlyUsd: allFaasHourly,
    allOnDemandHourlyUsd: allOdHourly,
    savingsVsOnDemandPct: allOdHourly > 0 ? round2((100 * (allOdHourly - totalHourly)) / allOdHourly) : 0,
    savingsVsServerlessPct: allFaasHourly > 0 ? round2((100 * (allFaasHourly - totalHourly)) / allFaasHourly) : 0,
    allocations,
  };
}
