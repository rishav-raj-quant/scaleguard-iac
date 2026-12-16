import type {
  K8sDeploymentResource,
  K8sHpaResource,
  K8sPdbResource,
  KarpenterNodePoolResource,
  ParsedScalingResource,
  PolicyFinding,
  TerraformAsgResource,
  TerraformLambdaProvisionedResource,
} from "../types.js";
import {
  HOURS_PER_MONTH,
  LAMBDA_PROVISIONED_GB_HOUR_USD,
  VCPU_HOURLY_ON_DEMAND,
  VCPU_HOURLY_SPOT,
  lookupInstancePrice,
} from "../pricing/catalog.js";

export function evaluatePolicies(resources: ParsedScalingResource[]): PolicyFinding[] {
  const findings: PolicyFinding[] = [];

  const deployments = new Map<string, K8sDeploymentResource>();
  const pdbs: K8sPdbResource[] = [];
  const hpas: K8sHpaResource[] = [];
  const nodePools: KarpenterNodePoolResource[] = [];
  const tfAsgs: TerraformAsgResource[] = [];
  const tfLambdas: TerraformLambdaProvisionedResource[] = [];

  for (const res of resources) {
    if (res.kind === "K8sDeployment") deployments.set(`${res.namespace}/${res.name}`, res);
    if (res.kind === "K8sPdb") pdbs.push(res);
    if (res.kind === "K8sHpa") hpas.push(res);
    if (res.kind === "KarpenterNodePool") nodePools.push(res);
    if (res.kind === "TerraformAsg") tfAsgs.push(res);
    if (res.kind === "TerraformLambdaProvisioned") tfLambdas.push(res);
  }

  // Evaluate Deployments (SG006)
  for (const dep of deployments.values()) {
    const missingReq = dep.containers.some((c) => c.cpuRequestCores <= 0 || c.memoryRequestGiB <= 0);
    if (missingReq) {
      findings.push({
        ruleId: "SG006",
        title: "Missing container CPU/Memory requests breaks HPA & Karpenter bin-packing",
        severity: "error",
        file: dep.file,
        resourceKind: "Deployment",
        resourceName: dep.name,
        message: `Deployment '${dep.name}' has container(s) without explicit CPU/memory requests.`,
        remediation: "Specify explicit resources.requests.cpu and memory so HPA utilization and Karpenter node sizing remain accurate.",
        estimatedMonthlyWasteUsd: 120,
        suggestedPatch: "resources:\n  requests:\n    cpu: \"500m\"\n    memory: \"1Gi\"",
      });
    }
    const bloated = dep.containers.find((c) => c.cpuLimitCores !== null && c.cpuRequestCores > 0 && c.cpuLimitCores / c.cpuRequestCores > 4.0);
    if (bloated) {
      findings.push({
        ruleId: "SG006",
        title: "Excessive CPU limit-to-request ratio distorts burst scheduling",
        severity: "info",
        file: dep.file,
        resourceKind: "Deployment",
        resourceName: dep.name,
        message: `Container '${bloated.name}' has limit/request ratio ${(bloated.cpuLimitCores! / bloated.cpuRequestCores).toFixed(1)}x (>4x).`,
        remediation: "Keep CPU limits <= 3x requests or remove CPU limits to avoid CFS throttling while preserving right-sized requests.",
        estimatedMonthlyWasteUsd: 45,
      });
    }
  }

  // Evaluate HPAs (SG001, SG002, SG005, SG008)
  for (const hpa of hpas) {
    const dep = deployments.get(`${hpa.namespace}/${hpa.targetName}`);
    const podCpu = dep ? Math.max(0.25, dep.containers.reduce((acc, c) => acc + c.cpuRequestCores, 0)) : 1.0;

    if (hpa.scaleDownStabilizationSec === null || hpa.scaleDownStabilizationSec < 60) {
      findings.push({
        ruleId: "SG001",
        title: "HPA missing scale-down stabilization window (node thrashing hazard)",
        severity: "warning",
        file: hpa.file,
        resourceKind: "HorizontalPodAutoscaler",
        resourceName: hpa.name,
        message: `HPA '${hpa.name}' has scaleDown.stabilizationWindowSeconds=${hpa.scaleDownStabilizationSec ?? "unset (<300s default or aggressive)"}, causing churn during bursty loads.`,
        remediation: "Set behavior.scaleDown.stabilizationWindowSeconds >= 180 and limit percent scale-down to 20%/min.",
        estimatedMonthlyWasteUsd: round2(podCpu * VCPU_HOURLY_ON_DEMAND * HOURS_PER_MONTH * 0.25 * hpa.minReplicas),
        suggestedPatch: "behavior:\n  scaleDown:\n    stabilizationWindowSeconds: 180\n    policies:\n      - type: Percent\n        value: 20\n        periodSeconds: 60",
      });
    }

    if (hpa.maxReplicas >= 100 || (hpa.minReplicas > 0 && hpa.maxReplicas / hpa.minReplicas > 25)) {
      const worstSpikeUsd = round2(hpa.maxReplicas * podCpu * VCPU_HOURLY_ON_DEMAND * 24);
      findings.push({
        ruleId: "SG002",
        title: "Unbounded HPA maxReplicas exposes cluster to runaway burst spend",
        severity: "warning",
        file: hpa.file,
        resourceKind: "HorizontalPodAutoscaler",
        resourceName: hpa.name,
        message: `HPA '${hpa.name}' allows scaling from ${hpa.minReplicas} up to ${hpa.maxReplicas} replicas (24h spike ceiling ~$${worstSpikeUsd}).`,
        remediation: "Cap maxReplicas to validated peak SLO capacity and pair with Karpenter NodePool CPU limits.",
        estimatedMonthlyWasteUsd: round2(worstSpikeUsd * 0.15),
      });
    }

    if (hpa.minReplicas >= 6 && (hpa.targetCpuUtilizationPct === null || hpa.targetCpuUtilizationPct < 55)) {
      const idleFloorUsd = round2((hpa.minReplicas - 2) * podCpu * VCPU_HOURLY_ON_DEMAND * HOURS_PER_MONTH * 0.5);
      findings.push({
        ruleId: "SG005",
        title: "High idle minReplicas combined with conservative CPU target",
        severity: "warning",
        file: hpa.file,
        resourceKind: "HorizontalPodAutoscaler",
        resourceName: hpa.name,
        message: `HPA '${hpa.name}' pins minReplicas=${hpa.minReplicas} at target=${hpa.targetCpuUtilizationPct ?? "unset"}% CPU.`,
        remediation: "Lower minReplicas using predictive warm-up or raise target averageUtilization to 65-75% to cut baseline spend.",
        estimatedMonthlyWasteUsd: idleFloorUsd,
      });
    }

    if (hpa.minReplicas >= 2) {
      const hasMatchingPdb = pdbs.some(
        (p) => p.namespace === hpa.namespace && (p.name.includes(hpa.targetName) || Object.values(p.matchLabels).includes(hpa.targetName)),
      );
      if (!hasMatchingPdb) {
        findings.push({
          ruleId: "SG008",
          title: "Multi-replica autoscaled service lacks PodDisruptionBudget",
          severity: "info",
          file: hpa.file,
          resourceKind: "HorizontalPodAutoscaler",
          resourceName: hpa.name,
          message: `Service '${hpa.targetName}' scales across >= ${hpa.minReplicas} replicas without a matching PodDisruptionBudget in namespace '${hpa.namespace}'.`,
          remediation: "Add a PodDisruptionBudget (minAvailable: 80% or maxUnavailable: 1) so Spot evictions & Karpenter consolidation remain graceful.",
          estimatedMonthlyWasteUsd: 0,
        });
      }
    }
  }

  // Evaluate Karpenter NodePools (SG003, SG004, SG007)
  for (const np of nodePools) {
    const hasSpot = np.capacityTypes.includes("spot");
    const hasOd = np.capacityTypes.includes("on-demand");
    if (hasSpot && !hasOd) {
      findings.push({
        ruleId: "SG003",
        title: "Spot-only Karpenter NodePool lacks On-Demand fallback",
        severity: "error",
        file: np.file,
        resourceKind: "NodePool",
        resourceName: np.name,
        message: `NodePool '${np.name}' permits only 'spot' capacity, risking capacity starvation during regional AZ spot reclamation storms.`,
        remediation: "Include 'on-demand' alongside 'spot' in karpenter.sh/capacity-type and enforce AZ topology spread.",
        estimatedMonthlyWasteUsd: 0,
        suggestedPatch: "- key: karpenter.sh/capacity-type\n  operator: In\n  values: [\"spot\", \"on-demand\"]",
      });
    }

    if (hasSpot && np.instanceTypes.length > 0 && np.instanceTypes.length < 3) {
      findings.push({
        ruleId: "SG004",
        title: "Insufficient Spot instance-type diversification (<3 SKUs)",
        severity: "warning",
        file: np.file,
        resourceKind: "NodePool",
        resourceName: np.name,
        message: `Spot NodePool '${np.name}' only lists ${np.instanceTypes.length} instance type(s): [${np.instanceTypes.join(", ")}].`,
        remediation: "Diversify across >= 4 compute/general SKUs (e.g., c7i, c7g, m7i, m6i) to lower correlated spot eviction frequency.",
        estimatedMonthlyWasteUsd: 35,
      });
    }

    if (!np.consolidationPolicy || np.cpuLimitCores === null) {
      findings.push({
        ruleId: "SG007",
        title: "Karpenter NodePool missing consolidation policy or CPU ceiling",
        severity: "warning",
        file: np.file,
        resourceKind: "NodePool",
        resourceName: np.name,
        message: `NodePool '${np.name}' has consolidationPolicy=${np.consolidationPolicy ?? "unset"} and cpuLimit=${np.cpuLimitCores ?? "unset"}.`,
        remediation: "Configure disruption.consolidationPolicy: WhenEmptyOrUnderutilized and set spec.limits.cpu.",
        estimatedMonthlyWasteUsd: 95,
      });
    }
  }

  // Evaluate Terraform ASGs / EKS Node Groups (SG010)
  for (const asg of tfAsgs) {
    const price = lookupInstancePrice(asg.instanceType);
    const avgNodes = Math.max(asg.minSize, asg.desiredCapacity);
    const potentialSpotSavings = round2(avgNodes * (price.onDemandHourlyUsd - price.spotHourlyUsd) * HOURS_PER_MONTH * 0.55);

    if (!asg.usesMixedInstancesPolicy && (asg.onDemandPercentageAboveBase === null || asg.onDemandPercentageAboveBase >= 100)) {
      findings.push({
        ruleId: "SG010",
        title: "Terraform scaling group is 100% On-Demand without MixedInstances / Spot allocation",
        severity: "warning",
        file: asg.file,
        resourceKind: "TerraformAsg",
        resourceName: asg.name,
        message: `Resource '${asg.name}' runs ${avgNodes}-${asg.maxSize} nodes purely On-Demand (${price.sku}).`,
        remediation: "Adopt mixed_instances_policy with an On-Demand base and diversified Spot capacity-optimized allocation.",
        estimatedMonthlyWasteUsd: potentialSpotSavings,
      });
    }
  }

  // Evaluate Terraform Lambda Provisioned Concurrency (SG009)
  for (const lam of tfLambdas) {
    if (!lam.hasAutoscalingTarget && lam.provisionedConcurrentExecutions >= 5) {
      // Assume 512MB avg function memory for waste benchmark
      const idleProvisionedUsd = round2(lam.provisionedConcurrentExecutions * 0.5 * LAMBDA_PROVISIONED_GB_HOUR_USD * HOURS_PER_MONTH * 0.6);
      findings.push({
        ruleId: "SG009",
        title: "Static Lambda Provisioned Concurrency without Application Auto Scaling",
        severity: "error",
        file: lam.file,
        resourceKind: "TerraformLambdaProvisioned",
        resourceName: lam.name,
        message: `Function '${lam.functionName}' pins ${lam.provisionedConcurrentExecutions} provisioned executions 24/7 with no aws_appautoscaling_target.`,
        remediation: "Attach aws_appautoscaling_target + scheduled/utilization scaling policy to scale down provisioned concurrency off-peak.",
        estimatedMonthlyWasteUsd: idleProvisionedUsd,
      });
    }
  }

  // Deduplicate exact (ruleId, resourceName, file)
  return findings;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export function spotSavingsPerVcpuHourly(): number {
  return VCPU_HOURLY_ON_DEMAND - VCPU_HOURLY_SPOT;
}
