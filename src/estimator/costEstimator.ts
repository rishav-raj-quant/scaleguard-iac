import {
  GIB_HOURLY_ON_DEMAND,
  GIB_HOURLY_SPOT,
  HOURS_PER_MONTH,
  LAMBDA_PROVISIONED_GB_HOUR_USD,
  VCPU_HOURLY_ON_DEMAND,
  VCPU_HOURLY_SPOT,
  lookupInstancePrice,
} from "../pricing/catalog.js";
import { scanPath } from "../parsers/iacParser.js";
import { evaluatePolicies } from "../rules/policyEngine.js";
import type {
  AnalysisReport,
  CostDiffReport,
  K8sDeploymentResource,
  K8sHpaResource,
  KarpenterNodePoolResource,
  ParsedScalingResource,
  ResourceCostProjection,
} from "../types.js";

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export function estimateResourceCosts(resources: ParsedScalingResource[]): ResourceCostProjection[] {
  const deployments = new Map<string, K8sDeploymentResource>();
  const nodePools: KarpenterNodePoolResource[] = [];
  const hpas: K8sHpaResource[] = [];

  for (const r of resources) {
    if (r.kind === "K8sDeployment") deployments.set(`${r.namespace}/${r.name}`, r);
    if (r.kind === "KarpenterNodePool") nodePools.push(r);
    if (r.kind === "K8sHpa") hpas.push(r);
  }

  const globalSpotEligiblePct = nodePools.some((np) => np.capacityTypes.includes("spot"))
    ? nodePools.some((np) => np.capacityTypes.includes("on-demand"))
      ? 0.6
      : 1.0
    : 0.0;

  const projections: ResourceCostProjection[] = [];

  for (const hpa of hpas) {
    const dep = deployments.get(`${hpa.namespace}/${hpa.targetName}`);
    const cpuPerPod = dep ? Math.max(0.25, dep.containers.reduce((s, c) => s + c.cpuRequestCores, 0)) : 1.0;
    const memPerPod = dep ? Math.max(0.5, dep.containers.reduce((s, c) => s + c.memoryRequestGiB, 0)) : 2.0;

    // Effective blended vCPU + GiB cost given Spot share
    const vcpuRate = globalSpotEligiblePct * VCPU_HOURLY_SPOT + (1 - globalSpotEligiblePct) * VCPU_HOURLY_ON_DEMAND;
    const memRate = globalSpotEligiblePct * GIB_HOURLY_SPOT + (1 - globalSpotEligiblePct) * GIB_HOURLY_ON_DEMAND;
    const podHourly = cpuPerPod * vcpuRate + memPerPod * memRate;

    // Diurnal expected replica duty cycle: 35% of headroom between min and 0.45*max
    const expectedReplicas = Math.min(hpa.maxReplicas, hpa.minReplicas + 0.25 * (hpa.maxReplicas - hpa.minReplicas));
    // Spike envelope: 15% of month running near 75% of maxReplicas + 85% steady expected
    const spikeReplicas = 0.85 * expectedReplicas + 0.15 * (0.8 * hpa.maxReplicas);

    projections.push({
      resourceName: hpa.name,
      resourceKind: "HorizontalPodAutoscaler",
      file: hpa.file,
      minMonthlyUsd: round2(hpa.minReplicas * podHourly * HOURS_PER_MONTH),
      expectedMonthlyUsd: round2(expectedReplicas * podHourly * HOURS_PER_MONTH),
      spikeMonthlyUsd: round2(spikeReplicas * podHourly * HOURS_PER_MONTH),
      spotEligiblePct: round2(globalSpotEligiblePct * 100),
    });
  }

  // Include standalone deployments not managed by an HPA
  const hpaTargets = new Set(hpas.map((h) => `${h.namespace}/${h.targetName}`));
  for (const [key, dep] of deployments.entries()) {
    if (hpaTargets.has(key)) continue;
    const cpuPerPod = Math.max(0.25, dep.containers.reduce((s, c) => s + c.cpuRequestCores, 0));
    const memPerPod = Math.max(0.5, dep.containers.reduce((s, c) => s + c.memoryRequestGiB, 0));
    const podHourly = cpuPerPod * VCPU_HOURLY_ON_DEMAND + memPerPod * GIB_HOURLY_ON_DEMAND;
    const monthly = round2(dep.replicas * podHourly * HOURS_PER_MONTH);
    projections.push({
      resourceName: dep.name,
      resourceKind: "Deployment",
      file: dep.file,
      minMonthlyUsd: monthly,
      expectedMonthlyUsd: monthly,
      spikeMonthlyUsd: monthly,
      spotEligiblePct: 0,
    });
  }

  for (const r of resources) {
    if (r.kind === "TerraformAsg") {
      const price = lookupInstancePrice(r.instanceType);
      const spotPct = r.usesMixedInstancesPolicy
        ? (100 - (r.onDemandPercentageAboveBase ?? 30)) / 100
        : r.onDemandPercentageAboveBase === 0
          ? 1.0
          : 0.0;
      const clampedSpot = Math.max(0, Math.min(1, spotPct));
      const hourlyPerNode = clampedSpot * price.spotHourlyUsd + (1 - clampedSpot) * price.onDemandHourlyUsd;
      const expNodes = r.minSize + 0.3 * (r.maxSize - r.minSize);
      const spikeNodes = 0.85 * expNodes + 0.15 * r.maxSize;
      projections.push({
        resourceName: r.name,
        resourceKind: "TerraformAsg",
        file: r.file,
        minMonthlyUsd: round2(r.minSize * hourlyPerNode * HOURS_PER_MONTH),
        expectedMonthlyUsd: round2(expNodes * hourlyPerNode * HOURS_PER_MONTH),
        spikeMonthlyUsd: round2(spikeNodes * hourlyPerNode * HOURS_PER_MONTH),
        spotEligiblePct: round2(clampedSpot * 100),
      });
    } else if (r.kind === "TerraformLambdaProvisioned") {
      const baseUsd = round2(r.provisionedConcurrentExecutions * 0.5 * LAMBDA_PROVISIONED_GB_HOUR_USD * HOURS_PER_MONTH);
      const expectedUsd = r.hasAutoscalingTarget ? round2(baseUsd * 0.45) : baseUsd;
      projections.push({
        resourceName: r.functionName,
        resourceKind: "TerraformLambdaProvisioned",
        file: r.file,
        minMonthlyUsd: r.hasAutoscalingTarget ? round2(baseUsd * 0.25) : baseUsd,
        expectedMonthlyUsd: expectedUsd,
        spikeMonthlyUsd: baseUsd,
        spotEligiblePct: 0,
      });
    }
  }

  return projections;
}

export function analyzeResources(targetPath: string, filesScanned: number, resources: ParsedScalingResource[]): AnalysisReport {
  const findings = evaluatePolicies(resources);
  const projections = estimateResourceCosts(resources);

  const errorCount = findings.filter((f) => f.severity === "error").length;
  const warningCount = findings.filter((f) => f.severity === "warning").length;
  const infoCount = findings.filter((f) => f.severity === "info").length;

  return {
    targetPath,
    summary: {
      filesScanned,
      resourcesParsed: resources.length,
      errorCount,
      warningCount,
      infoCount,
      minMonthlyUsd: round2(projections.reduce((s, p) => s + p.minMonthlyUsd, 0)),
      expectedMonthlyUsd: round2(projections.reduce((s, p) => s + p.expectedMonthlyUsd, 0)),
      spikeMonthlyUsd: round2(projections.reduce((s, p) => s + p.spikeMonthlyUsd, 0)),
      estimatedMonthlyWasteUsd: round2(findings.reduce((s, f) => s + f.estimatedMonthlyWasteUsd, 0)),
    },
    findings,
    projections,
  };
}

export function analyzePath(targetPath: string): AnalysisReport {
  const { filesScanned, resources } = scanPath(targetPath);
  return analyzeResources(targetPath, filesScanned, resources);
}

export function diffReports(base: AnalysisReport, head: AnalysisReport): CostDiffReport {
  const delta = round2(head.summary.expectedMonthlyUsd - base.summary.expectedMonthlyUsd);
  const pct = base.summary.expectedMonthlyUsd > 0 ? round2((100 * delta) / base.summary.expectedMonthlyUsd) : 0;
  const spikeDelta = round2(head.summary.spikeMonthlyUsd - base.summary.spikeMonthlyUsd);

  const keyOf = (f: { ruleId: string; resourceName: string }) => `${f.ruleId}::${f.resourceName}`;
  const baseKeys = new Set(base.findings.map(keyOf));
  const headKeys = new Set(head.findings.map(keyOf));

  return {
    baseExpectedMonthlyUsd: base.summary.expectedMonthlyUsd,
    headExpectedMonthlyUsd: head.summary.expectedMonthlyUsd,
    monthlyDeltaUsd: delta,
    monthlyDeltaPct: pct,
    spikeDeltaUsd: spikeDelta,
    newFindings: head.findings.filter((f) => !baseKeys.has(keyOf(f))),
    resolvedFindings: base.findings.filter((f) => !headKeys.has(keyOf(f))),
  };
}
