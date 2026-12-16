export type Severity = "error" | "warning" | "info";

export interface K8sContainerResources {
  name: string;
  cpuRequestCores: number;
  cpuLimitCores: number | null;
  memoryRequestGiB: number;
  memoryLimitGiB: number | null;
}

export interface K8sDeploymentResource {
  kind: "K8sDeployment";
  file: string;
  name: string;
  namespace: string;
  replicas: number;
  containers: K8sContainerResources[];
  hasTopologySpread: boolean;
}

export interface K8sHpaResource {
  kind: "K8sHpa";
  file: string;
  name: string;
  namespace: string;
  targetName: string;
  minReplicas: number;
  maxReplicas: number;
  targetCpuUtilizationPct: number | null;
  scaleDownStabilizationSec: number | null;
  scaleUpStabilizationSec: number | null;
  usesCustomOrExternalMetric: boolean;
}

export interface K8sPdbResource {
  kind: "K8sPdb";
  file: string;
  name: string;
  namespace: string;
  minAvailable: string | number | null;
  maxUnavailable: string | number | null;
  matchLabels: Record<string, string>;
}

export interface KarpenterNodePoolResource {
  kind: "KarpenterNodePool";
  file: string;
  name: string;
  instanceTypes: string[];
  capacityTypes: string[];
  zones: string[];
  consolidationPolicy: string | null;
  consolidateAfter: string | null;
  cpuLimitCores: number | null;
  memoryLimitGiB: number | null;
}

export interface TerraformAsgResource {
  kind: "TerraformAsg";
  file: string;
  name: string;
  minSize: number;
  maxSize: number;
  desiredCapacity: number;
  instanceType: string | null;
  usesMixedInstancesPolicy: boolean;
  onDemandPercentageAboveBase: number | null;
  spotInstanceTypes: string[];
}

export interface TerraformLambdaProvisionedResource {
  kind: "TerraformLambdaProvisioned";
  file: string;
  name: string;
  functionName: string;
  provisionedConcurrentExecutions: number;
  hasAutoscalingTarget: boolean;
}

export type ParsedScalingResource =
  | K8sDeploymentResource
  | K8sHpaResource
  | K8sPdbResource
  | KarpenterNodePoolResource
  | TerraformAsgResource
  | TerraformLambdaProvisionedResource;

export interface PolicyFinding {
  ruleId: string;
  title: string;
  severity: Severity;
  file: string;
  resourceKind: string;
  resourceName: string;
  message: string;
  remediation: string;
  estimatedMonthlyWasteUsd: number;
  suggestedPatch?: string;
}

export interface ResourceCostProjection {
  resourceName: string;
  resourceKind: string;
  file: string;
  minMonthlyUsd: number;
  expectedMonthlyUsd: number;
  spikeMonthlyUsd: number;
  spotEligiblePct: number;
}

export interface AnalysisSummary {
  filesScanned: number;
  resourcesParsed: number;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  minMonthlyUsd: number;
  expectedMonthlyUsd: number;
  spikeMonthlyUsd: number;
  estimatedMonthlyWasteUsd: number;
}

export interface AnalysisReport {
  targetPath: string;
  summary: AnalysisSummary;
  findings: PolicyFinding[];
  projections: ResourceCostProjection[];
}

export interface CostDiffReport {
  baseExpectedMonthlyUsd: number;
  headExpectedMonthlyUsd: number;
  monthlyDeltaUsd: number;
  monthlyDeltaPct: number;
  spikeDeltaUsd: number;
  newFindings: PolicyFinding[];
  resolvedFindings: PolicyFinding[];
}

export interface TierRouteAllocation {
  tier: "reserved" | "spot" | "on_demand" | "serverless_faas";
  routedRps: number;
  sharePct: number;
  hourlyUsd: number;
  marginalCostPerMillionReqUsd: number;
  expectedColdStartPenaltyMs: number;
}

export interface RoutingPlan {
  totalRps: number;
  durationMs: number;
  memoryMb: number;
  totalHourlyUsd: number;
  blendedCostPerMillionReqUsd: number;
  allServerlessHourlyUsd: number;
  allOnDemandHourlyUsd: number;
  savingsVsOnDemandPct: number;
  savingsVsServerlessPct: number;
  allocations: TierRouteAllocation[];
}

export interface CrossoverPoint {
  rps: number;
  serverlessHourlyUsd: number;
  spotContainerHourlyUsd: number;
  onDemandContainerHourlyUsd: number;
  cheapestTier: "serverless_faas" | "spot" | "on_demand";
}
