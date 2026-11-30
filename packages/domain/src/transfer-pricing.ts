import { parseAcquisitionDecimal } from './acquisition-cost.ts';
import { assertMinorAmount, formatAed, parseAed, roundNonnegativeHalfUp } from './money.ts';

export type RateMargin = { kind: 'FIXED_RATE'; amount: string } | { kind: 'PERCENTAGE'; basisPoints: number } |
  { kind: 'AMOUNT_TIERS'; bands: readonly { fromAed: string; amount: string }[] };
export type CatalogueMargin = { kind: 'FIXED_AED'; amount: string } | { kind: 'PERCENTAGE'; basisPoints: number } |
  { kind: 'AMOUNT_TIERS'; bands: readonly { fromAed: string; amount: string }[] };
export type PricingPolicy =
  | { kind: 'REMITTANCE'; margin: RateMargin; serviceFeeAed: string; operatingCostAed: string }
  | { kind: 'CATALOGUE'; margin: CatalogueMargin; serviceFeeAed: string; operatingCostAed: string };

const ratePlaces = 12;
const rateBase = 10n ** BigInt(ratePlaces);
const costPlaces = 20;
const costUnitsPerFil = 10n ** BigInt(costPlaces - 2);
const bpsBase = 10_000n;

function rate(value: string) {
  const { coefficient, scale } = parseAcquisitionDecimal(value, ratePlaces, 12);
  return coefficient * 10n ** BigInt(ratePlaces - scale);
}

function ratio(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 10_000) throw new RangeError('Invalid margin basis points');
  return BigInt(value);
}

function band(margin: Extract<RateMargin, { kind: 'AMOUNT_TIERS' }>, amount: bigint, parse: (input: string) => bigint,
  unitsPerFil = 1n) {
  if (!Array.isArray(margin.bands) || !margin.bands.length || margin.bands.length > 50) throw new RangeError('Invalid margin tiers');
  let previous = -1n, selected = 0n;
  for (const [index, item] of margin.bands.entries()) {
    const start = parseAed(item.fromAed) * unitsPerFil;
    if (start <= previous || index === 0 && start !== 0n) throw new RangeError('Invalid margin tiers');
    const value = parse(item.amount);
    if (amount >= start) selected = value;
    previous = start;
  }
  return selected;
}

function signedAed(value: bigint) {
  return value < 0n ? '-' + formatAed(-value) : formatAed(value);
}

function roundSigned(numerator: bigint, denominator: bigint) {
  return numerator < 0n ? -roundNonnegativeHalfUp(-numerator, denominator) : roundNonnegativeHalfUp(numerator, denominator);
}

function rateText(value: bigint) {
  return String(value / rateBase) + '.' + String(value % rateBase).padStart(ratePlaces,'0');
}

export function validatePricingPolicy(policy: PricingPolicy): void {
  if (policy.kind !== 'REMITTANCE' && policy.kind !== 'CATALOGUE') throw new RangeError('Invalid pricing kind');
  parseAed(policy.serviceFeeAed);
  parseAed(policy.operatingCostAed);
  switch (policy.margin.kind) {
    case 'FIXED_RATE':
      if (policy.kind !== 'REMITTANCE') throw new RangeError('Expected catalogue margin');
      rate(policy.margin.amount);
      break;
    case 'FIXED_AED':
      if (policy.kind !== 'CATALOGUE') throw new RangeError('Expected remittance margin');
      parseAed(policy.margin.amount);
      break;
    case 'PERCENTAGE':
      ratio(policy.margin.basisPoints);
      break;
    case 'AMOUNT_TIERS':
      band(policy.margin, 0n, policy.kind==='REMITTANCE' ? rate : parseAed);
      break;
    default: throw new RangeError('Invalid margin type');
  }
}

/** Supplier and customer rates use destination units per AED. Monetary outputs round half up at settlement. */
export function calculateRemittancePricing(sendAed: string, supplierRate: string, policy: Extract<PricingPolicy,{ kind:'REMITTANCE' }>) {
  validatePricingPolicy(policy);
  const send = parseAed(sendAed), supplier = rate(supplierRate);
  if (send===0n || supplier===0n) throw new RangeError('Expected positive transfer and rate');
  const margin = policy.margin.kind==='FIXED_RATE' ? rate(policy.margin.amount) : policy.margin.kind==='PERCENTAGE'
    ? roundNonnegativeHalfUp(supplier*ratio(policy.margin.basisPoints),bpsBase) : band(policy.margin,send,rate);
  const customer = supplier-margin;
  if (customer<=0n) throw new RangeError('Margin must be below the supplier rate');
  const payout = roundNonnegativeHalfUp(send*customer,rateBase);
  if (payout===0n) throw new RangeError('Payout is below the supported minimum');
  const fee = parseAed(policy.serviceFeeAed), cost = parseAed(policy.operatingCostAed);
  // Estimate the spread using the actual rounded payout.
  const gross = roundSigned(send*supplier-payout*rateBase,supplier) + fee;
  return {
    sendAed:formatAed(send), feeAed:formatAed(fee), totalAed:formatAed(send+fee),
    supplierRate:rateText(supplier), customerRate:rateText(customer), payout:formatAed(payout),
    grossProfitAed:signedAed(gross), estimatedProfitAed:signedAed(gross-cost),
  };
}

/** Retain the exact Layer 1 amount through the selling calculation, then round to AED fils. */
export function calculateCatalogueSellingPrice(convertedAed: string, policy: Extract<PricingPolicy,{ kind:'CATALOGUE' }>) {
  validatePricingPolicy(policy);
  const unit = parseAcquisitionDecimal(convertedAed,costPlaces,15);
  const cost = unit.coefficient * 10n ** BigInt(costPlaces-unit.scale);
  if (cost===0n) throw new RangeError('Expected a positive acquisition basis');
  assertMinorAmount(roundNonnegativeHalfUp(cost,costUnitsPerFil),'Layer 1 amount');
  const flat = (amount: string) => parseAed(amount)*costUnitsPerFil;
  const margin = policy.margin.kind==='FIXED_AED' ? flat(policy.margin.amount) : policy.margin.kind==='PERCENTAGE'
    ? roundNonnegativeHalfUp(cost*ratio(policy.margin.basisPoints),bpsBase)
    : band(policy.margin,cost,flat,costUnitsPerFil);
  const total = roundNonnegativeHalfUp(cost+margin+flat(policy.serviceFeeAed),costUnitsPerFil);
  const net = roundSigned(total*costUnitsPerFil-cost-flat(policy.operatingCostAed),costUnitsPerFil);
  return { convertedAed, sellingPriceAed:formatAed(total), estimatedProfitAed:signedAed(net) };
}
