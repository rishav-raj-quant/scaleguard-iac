import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import type {
  K8sContainerResources,
  K8sDeploymentResource,
  K8sHpaResource,
  K8sPdbResource,
  KarpenterNodePoolResource,
  ParsedScalingResource,
  TerraformAsgResource,
  TerraformLambdaProvisionedResource,
} from "../types.js";

export function parseCpuQuantity(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw !== "string") return 0;
  const s = raw.trim();
  if (s.endsWith("m")) {
    const val = Number.parseFloat(s.slice(0, -1));
    return Number.isFinite(val) ? val / 1000 : 0;
  }
  const val = Number.parseFloat(s);
  return Number.isFinite(val) ? val : 0;
}

export function parseMemoryGiB(raw: unknown): number {
  if (typeof raw === "number") return raw / (1024 ** 3);
  if (typeof raw !== "string") return 0;
  const s = raw.trim();
  const num = Number.parseFloat(s);
  if (!Number.isFinite(num)) return 0;
  if (s.endsWith("Gi")) return num;
  if (s.endsWith("Mi")) return num / 1024;
  if (s.endsWith("G")) return (num * 1e9) / (1024 ** 3);
  if (s.endsWith("M")) return (num * 1e6) / (1024 ** 3);
  return num;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function parseK8sDocument(doc: unknown, file: string): ParsedScalingResource | null {
  const obj = asRecord(doc);
  const kind = typeof obj.kind === "string" ? obj.kind : "";
  const metadata = asRecord(obj.metadata);
  const spec = asRecord(obj.spec);
  const name = typeof metadata.name === "string" ? metadata.name : "unnamed";
  const namespace = typeof metadata.namespace === "string" ? metadata.namespace : "default";

  if (kind === "Deployment") {
    const templateSpec = asRecord(asRecord(spec.template).spec);
    const rawContainers = Array.isArray(templateSpec.containers) ? templateSpec.containers : [];
    const containers: K8sContainerResources[] = rawContainers.map((c) => {
      const cObj = asRecord(c);
      const res = asRecord(cObj.resources);
      const req = asRecord(res.requests);
      const lim = asRecord(res.limits);
      return {
        name: typeof cObj.name === "string" ? cObj.name : "container",
        cpuRequestCores: parseCpuQuantity(req.cpu),
        cpuLimitCores: lim.cpu !== undefined ? parseCpuQuantity(lim.cpu) : null,
        memoryRequestGiB: parseMemoryGiB(req.memory),
        memoryLimitGiB: lim.memory !== undefined ? parseMemoryGiB(lim.memory) : null,
      };
    });
    return {
      kind: "K8sDeployment",
      file,
      name,
      namespace,
      replicas: typeof spec.replicas === "number" ? spec.replicas : 1,
      containers,
      hasTopologySpread: Array.isArray(templateSpec.topologySpreadConstraints) && templateSpec.topologySpreadConstraints.length > 0,
    } satisfies K8sDeploymentResource;
  }

  if (kind === "HorizontalPodAutoscaler") {
    const scaleRef = asRecord(spec.scaleTargetRef);
    const behavior = asRecord(spec.behavior);
    const scaleDown = asRecord(behavior.scaleDown);
    const scaleUp = asRecord(behavior.scaleUp);
    const metrics = Array.isArray(spec.metrics) ? spec.metrics : [];

    let targetCpuPct: number | null =
      typeof spec.targetCPUUtilizationPercentage === "number" ? spec.targetCPUUtilizationPercentage : null;
    let usesCustom = false;
    for (const m of metrics) {
      const mObj = asRecord(m);
      if (mObj.type === "Resource") {
        const r = asRecord(mObj.resource);
        if (r.name === "cpu") {
          const tgt = asRecord(r.target);
          if (typeof tgt.averageUtilization === "number") {
            targetCpuPct = tgt.averageUtilization;
          }
        }
      } else if (mObj.type === "Pods" || mObj.type === "External" || mObj.type === "Object") {
        usesCustom = true;
      }
    }

    return {
      kind: "K8sHpa",
      file,
      name,
      namespace,
      targetName: typeof scaleRef.name === "string" ? scaleRef.name : name,
      minReplicas: typeof spec.minReplicas === "number" ? spec.minReplicas : 1,
      maxReplicas: typeof spec.maxReplicas === "number" ? spec.maxReplicas : 10,
      targetCpuUtilizationPct: targetCpuPct,
      scaleDownStabilizationSec:
        typeof scaleDown.stabilizationWindowSeconds === "number" ? scaleDown.stabilizationWindowSeconds : null,
      scaleUpStabilizationSec:
        typeof scaleUp.stabilizationWindowSeconds === "number" ? scaleUp.stabilizationWindowSeconds : null,
      usesCustomOrExternalMetric: usesCustom,
    } satisfies K8sHpaResource;
  }

  if (kind === "PodDisruptionBudget") {
    const selector = asRecord(spec.selector);
    const matchLabels = asRecord(selector.matchLabels);
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(matchLabels)) {
      if (typeof v === "string") labels[k] = v;
    }
    return {
      kind: "K8sPdb",
      file,
      name,
      namespace,
      minAvailable:
        typeof spec.minAvailable === "number" || typeof spec.minAvailable === "string"
          ? spec.minAvailable
          : null,
      maxUnavailable:
        typeof spec.maxUnavailable === "number" || typeof spec.maxUnavailable === "string"
          ? spec.maxUnavailable
          : null,
      matchLabels: labels,
    } satisfies K8sPdbResource;
  }

  if (kind === "NodePool") {
    const tmplSpec = asRecord(asRecord(spec.template).spec);
    const reqs = Array.isArray(tmplSpec.requirements) ? tmplSpec.requirements : [];
    let instanceTypes: string[] = [];
    let capacityTypes: string[] = [];
    let zones: string[] = [];

    for (const req of reqs) {
      const rObj = asRecord(req);
      const key = typeof rObj.key === "string" ? rObj.key : "";
      const vals = Array.isArray(rObj.values) ? rObj.values.filter((v): v is string => typeof v === "string") : [];
      if (key === "node.kubernetes.io/instance-type") instanceTypes = vals;
      if (key === "karpenter.sh/capacity-type") capacityTypes = vals;
      if (key === "topology.kubernetes.io/zone") zones = vals;
    }

    const disruption = asRecord(spec.disruption);
    const limits = asRecord(spec.limits);
    return {
      kind: "KarpenterNodePool",
      file,
      name,
      instanceTypes,
      capacityTypes,
      zones,
      consolidationPolicy: typeof disruption.consolidationPolicy === "string" ? disruption.consolidationPolicy : null,
      consolidateAfter: typeof disruption.consolidateAfter === "string" ? disruption.consolidateAfter : null,
      cpuLimitCores: limits.cpu !== undefined ? parseCpuQuantity(String(limits.cpu)) : null,
      memoryLimitGiB: limits.memory !== undefined ? parseMemoryGiB(String(limits.memory)) : null,
    } satisfies KarpenterNodePoolResource;
  }

  return null;
}

function extractBalancedBlock(text: string, openBraceIndex: number): { block: string; endIndex: number } {
  let depth = 0;
  let inString = false;
  let escapeNext = false;
  for (let i = openBraceIndex; i < text.length; i++) {
    const ch = text[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) {
        return { block: text.slice(openBraceIndex + 1, i), endIndex: i };
      }
    }
  }
  return { block: text.slice(openBraceIndex + 1), endIndex: text.length - 1 };
}

function readHclNumber(block: string, key: string): number | null {
  const re = new RegExp(`\\b${key}\\s*=\\s*(\\d+(?:\\.\\d+)?)`);
  const m = re.exec(block);
  return m && m[1] ? Number.parseFloat(m[1]) : null;
}

function readHclString(block: string, key: string): string | null {
  const re = new RegExp(`\\b${key}\\s*=\\s*"([^"]+)"`);
  const m = re.exec(block);
  return m && m[1] ? m[1] : null;
}

function readHclStringArray(block: string, key: string): string[] {
  const re = new RegExp(`\\b${key}\\s*=\\s*\\[([^\\]]*)\\]`, "s");
  const m = re.exec(block);
  if (!m || !m[1]) return [];
  return [...m[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]).filter((x): x is string => Boolean(x));
}

export function parseTerraformHcl(content: string, file: string): ParsedScalingResource[] {
  const resources: ParsedScalingResource[] = [];
  const headerRe = /resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/g;
  const rawAsgs: { name: string; body: string }[] = [];
  const rawEksGroups: { name: string; body: string }[] = [];
  const rawLambdas: { name: string; body: string }[] = [];
  const autoscalingTargets = new Set<string>();

  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(content)) !== null) {
    const rType = match[1];
    const rName = match[2] ?? "unnamed";
    const braceIdx = match.index + match[0].length - 1;
    const { block, endIndex } = extractBalancedBlock(content, braceIdx);
    headerRe.lastIndex = endIndex + 1;

    if (rType === "aws_autoscaling_group") rawAsgs.push({ name: rName, body: block });
    if (rType === "aws_eks_node_group") rawEksGroups.push({ name: rName, body: block });
    if (rType === "aws_lambda_provisioned_concurrency_config") rawLambdas.push({ name: rName, body: block });
    if (rType === "aws_appautoscaling_target") {
      const resourceId = readHclString(block, "resource_id");
      if (resourceId) autoscalingTargets.add(resourceId);
      if (block.includes("function:")) autoscalingTargets.add(block);
    }
  }

  for (const asg of rawAsgs) {
    const minSize = readHclNumber(asg.body, "min_size") ?? 1;
    const maxSize = readHclNumber(asg.body, "max_size") ?? Math.max(minSize, 3);
    const desired = readHclNumber(asg.body, "desired_capacity") ?? minSize;
    const hasMixed = /\bmixed_instances_policy\s*\{/.test(asg.body);
    const odPct = readHclNumber(asg.body, "on_demand_percentage_above_base_capacity");
    const overrides = [...asg.body.matchAll(/\binstance_type\s*=\s*"([^"]+)"/g)]
      .map((m) => m[1])
      .filter((x): x is string => Boolean(x));

    resources.push({
      kind: "TerraformAsg",
      file,
      name: asg.name,
      minSize,
      maxSize,
      desiredCapacity: desired,
      instanceType: overrides[0] ?? null,
      usesMixedInstancesPolicy: hasMixed,
      onDemandPercentageAboveBase: odPct,
      spotInstanceTypes: overrides,
    });
  }

  for (const eks of rawEksGroups) {
    const minSize = readHclNumber(eks.body, "min_size") ?? 1;
    const maxSize = readHclNumber(eks.body, "max_size") ?? 4;
    const desired = readHclNumber(eks.body, "desired_size") ?? minSize;
    const capType = readHclString(eks.body, "capacity_type");
    const types = readHclStringArray(eks.body, "instance_types");
    const isSpot = capType?.toUpperCase() === "SPOT";

    resources.push({
      kind: "TerraformAsg",
      file,
      name: eks.name,
      minSize,
      maxSize,
      desiredCapacity: desired,
      instanceType: types[0] ?? null,
      usesMixedInstancesPolicy: isSpot && types.length >= 2,
      onDemandPercentageAboveBase: isSpot ? 0 : 100,
      spotInstanceTypes: isSpot ? types : [],
    });
  }

  for (const lam of rawLambdas) {
    const fnName = readHclString(lam.body, "function_name") ?? lam.name;
    const prov = readHclNumber(lam.body, "provisioned_concurrent_executions") ?? 1;
    const hasTarget = [...autoscalingTargets].some((t) => t.includes(fnName));
    resources.push({
      kind: "TerraformLambdaProvisioned",
      file,
      name: lam.name,
      functionName: fnName,
      provisionedConcurrentExecutions: prov,
      hasAutoscalingTarget: hasTarget,
    });
  }

  return resources;
}

export function parseFileContent(content: string, filePath: string): ParsedScalingResource[] {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".yaml" || ext === ".yml") {
    const docs = yaml.loadAll(content);
    const out: ParsedScalingResource[] = [];
    for (const d of docs) {
      const parsed = parseK8sDocument(d, filePath);
      if (parsed) out.push(parsed);
    }
    return out;
  }
  if (ext === ".tf") {
    return parseTerraformHcl(content, filePath);
  }
  return [];
}

export function scanPath(targetPath: string): { filesScanned: number; resources: ParsedScalingResource[] } {
  const resolved = path.resolve(targetPath);
  const files: string[] = [];

  function walk(cur: string): void {
    const stat = fs.statSync(cur);
    if (stat.isFile()) {
      files.push(cur);
      return;
    }
    for (const entry of fs.readdirSync(cur)) {
      if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
      walk(path.join(cur, entry));
    }
  }

  walk(resolved);
  const supported = files.filter((f) => [".yaml", ".yml", ".tf"].includes(path.extname(f).toLowerCase()));
  const resources: ParsedScalingResource[] = [];
  for (const file of supported) {
    const content = fs.readFileSync(file, "utf8");
    resources.push(...parseFileContent(content, file));
  }
  return { filesScanned: supported.length, resources };
}
