export interface InstancePricing {
  sku: string;
  vcpu: number;
  memoryGiB: number;
  onDemandHourlyUsd: number;
  spotHourlyUsd: number;
  reservedHourlyUsd: number;
}

export const INSTANCE_PRICING_CATALOG: Record<string, InstancePricing> = {
  "t3.medium": { sku: "t3.medium", vcpu: 2, memoryGiB: 4, onDemandHourlyUsd: 0.0416, spotHourlyUsd: 0.0135, reservedHourlyUsd: 0.0262 },
  "t3.large": { sku: "t3.large", vcpu: 2, memoryGiB: 8, onDemandHourlyUsd: 0.0832, spotHourlyUsd: 0.0265, reservedHourlyUsd: 0.0524 },
  "c7i.large": { sku: "c7i.large", vcpu: 2, memoryGiB: 4, onDemandHourlyUsd: 0.089, spotHourlyUsd: 0.031, reservedHourlyUsd: 0.056 },
  "c7i.xlarge": { sku: "c7i.xlarge", vcpu: 4, memoryGiB: 8, onDemandHourlyUsd: 0.178, spotHourlyUsd: 0.058, reservedHourlyUsd: 0.112 },
  "c7i.2xlarge": { sku: "c7i.2xlarge", vcpu: 8, memoryGiB: 16, onDemandHourlyUsd: 0.357, spotHourlyUsd: 0.114, reservedHourlyUsd: 0.225 },
  "c7g.2xlarge": { sku: "c7g.2xlarge", vcpu: 8, memoryGiB: 16, onDemandHourlyUsd: 0.29, spotHourlyUsd: 0.095, reservedHourlyUsd: 0.183 },
  "m6i.large": { sku: "m6i.large", vcpu: 2, memoryGiB: 8, onDemandHourlyUsd: 0.096, spotHourlyUsd: 0.033, reservedHourlyUsd: 0.061 },
  "m6i.xlarge": { sku: "m6i.xlarge", vcpu: 4, memoryGiB: 16, onDemandHourlyUsd: 0.192, spotHourlyUsd: 0.065, reservedHourlyUsd: 0.121 },
  "m7i.xlarge": { sku: "m7i.xlarge", vcpu: 4, memoryGiB: 16, onDemandHourlyUsd: 0.202, spotHourlyUsd: 0.068, reservedHourlyUsd: 0.127 },
  "m7i.2xlarge": { sku: "m7i.2xlarge", vcpu: 8, memoryGiB: 32, onDemandHourlyUsd: 0.403, spotHourlyUsd: 0.135, reservedHourlyUsd: 0.254 },
  "r7i.xlarge": { sku: "r7i.xlarge", vcpu: 4, memoryGiB: 32, onDemandHourlyUsd: 0.265, spotHourlyUsd: 0.088, reservedHourlyUsd: 0.167 },
};

export const VCPU_HOURLY_ON_DEMAND = 0.0445;
export const GIB_HOURLY_ON_DEMAND = 0.0055;
export const VCPU_HOURLY_SPOT = 0.0155;
export const GIB_HOURLY_SPOT = 0.0019;
export const VCPU_HOURLY_RESERVED = 0.028;
export const GIB_HOURLY_RESERVED = 0.0034;

// AWS Lambda / Serverless unit economics
export const LAMBDA_REQUEST_USD = 0.20 / 1_000_000;
export const LAMBDA_GB_SECOND_USD = 0.0000166667;
export const LAMBDA_PROVISIONED_GB_HOUR_USD = 0.0000041667 * 3600; // ~$0.015/GB-hr
export const HOURS_PER_MONTH = 730;

export function lookupInstancePrice(sku: string | null): InstancePricing {
  if (sku && INSTANCE_PRICING_CATALOG[sku]) {
    return INSTANCE_PRICING_CATALOG[sku];
  }
  return {
    sku: sku ?? "m7i.xlarge(default)",
    vcpu: 4,
    memoryGiB: 16,
    onDemandHourlyUsd: 0.192,
    spotHourlyUsd: 0.065,
    reservedHourlyUsd: 0.121,
  };
}
