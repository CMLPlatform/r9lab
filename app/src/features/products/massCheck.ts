import type { Product } from '@/types/Product';

/*
 * The weight-field subset of the backend's mass checks
 * (backend/app/api/data_collection/mass_checks.py, which holds the reasoning behind each
 * tolerance). The product page's summary reads the full set from the API; this copy runs
 * while typing and offline. tests/test_mass_check_tolerances.py keeps the numbers equal.
 */
export const SCALE_SLACK_G = 1.0;
export const PART_OVER_PARENT_TOLERANCE = 0.05;
export const PARTS_OVER_WARNING_RATIO = 1.15;
export const PARTS_OVER_ERROR_RATIO = 1.25;
export const SLIP_LOG10_TOLERANCE = 0.1;
export const SLIP_CLOSES_BAND = [0.9, 1.1] as const;
export const SIBLINGS_MIN_REFERENCES = 2;
export const SIBLINGS_AGREE_FACTOR = 1.5;
export const MIN_PLAUSIBLE_WEIGHT_G = 0.001;
export const MAX_PLAUSIBLE_WEIGHT_G = 1_000_000;

const SLIP_POWERS = [1, 2, 3] as const;

export type MassSeverity = 'error' | 'warning' | 'info';

/** One check on the weight or amount being edited, worded for the person typing it. */
export type InlineMassFinding = {
  rule:
    | 'component_heavier_than_parent'
    | 'amount_exceeds_parent'
    | 'parts_exceed_parent'
    | 'unit_slip_siblings'
    | 'weight_too_small'
    | 'weight_too_large';
  severity: MassSeverity;
  /** Which field the message belongs under. */
  field: 'weight' | 'amountInParent';
  message: string;
  /** A weight that would make the parent add up, when a decimal slip would explain the gap. */
  suggestedG?: number;
};

const grams = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const fmt = (g: number) => `${grams.format(g)} g`;

const amountOf = (product: Product) => product.amountInParent ?? 1;

/** Known weight times amount. If a part was not weighed, the sum is only a lower bound. */
function partsSum(parts: Product[]) {
  let total = 0;
  let partial = false;
  for (const part of parts) {
    const weight = part.physicalProperties.weight;
    if (weight === undefined) partial = true;
    else total += weight * amountOf(part);
  }
  return { total, partial };
}

function slipPower(ratio: number): number | undefined {
  if (!(ratio > 0)) return undefined;
  const log = Math.log10(ratio);
  const power = Math.round(log);
  return SLIP_POWERS.includes(Math.abs(power) as 1 | 2 | 3) &&
    Math.abs(log - power) <= SLIP_LOG10_TOLERANCE
    ? power
    : undefined;
}

/** The weight / 10^k (k = 1, 2, 3) that brings `others + weight * amount` within the closing band of `parent`. */
function decimalSlip(weight: number, amount: number, others: number, parent: number) {
  let best: { fixed: number; distance: number } | undefined;
  for (const power of SLIP_POWERS) {
    const fixed = weight / 10 ** power;
    const ratio = (others + fixed * amount) / parent;
    if (ratio >= SLIP_CLOSES_BAND[0] && ratio <= SLIP_CLOSES_BAND[1]) {
      const distance = Math.abs(ratio - 1);
      if (!best || distance < best.distance) best = { fixed, distance };
    }
  }
  return best ? Math.round(best.fixed * 1e6) / 1e6 : undefined;
}

// A trailing letter or number ("Blade 2", "Frame-B") marks one of a set of namesakes.
const NAMESAKE_SUFFIX = /[\s_#-]+(?:[a-z]|\d+)$/;
const normalizedName = (name: string) => name.trim().toLowerCase().replace(NAMESAKE_SUFFIX, '');

/**
 * Checks on the weight and amount of `product` against its parent, its namesake siblings and
 * its own parts. `parent` is the parent's record with its first-level components, or undefined
 * for a base product or while it loads.
 */
export function inlineMassFindings(product: Product, parent?: Product): InlineMassFinding[] {
  // Form values can be partial while a record hydrates.
  const weight = product.physicalProperties?.weight;
  if (weight === undefined || !(weight > 0)) return [];
  const findings: InlineMassFinding[] = [];

  if (weight < MIN_PLAUSIBLE_WEIGHT_G) {
    findings.push({
      rule: 'weight_too_small',
      severity: 'warning',
      field: 'weight',
      message: `${fmt(weight)} is below what a lab scale reads. Weights are in grams.`,
    });
  } else if (weight > MAX_PLAUSIBLE_WEIGHT_G) {
    findings.push({
      rule: 'weight_too_large',
      severity: 'warning',
      field: 'weight',
      message: `${fmt(weight)} is over a tonne. Weights are in grams.`,
    });
  }

  const parentWeight = parent?.physicalProperties.weight;
  const amount = amountOf(product);
  const siblings = (parent?.components ?? []).filter((part) => part.id !== product.id);

  if (parent && parentWeight !== undefined && parentWeight > 0) {
    const limit = parentWeight * (1 + PART_OVER_PARENT_TOLERANCE) + SCALE_SLACK_G;
    const { total: siblingSum, partial } = partsSum(siblings);
    if (weight > limit) {
      findings.push({
        rule: 'component_heavier_than_parent',
        severity: 'error',
        field: 'weight',
        message: `${fmt(weight)} is more than ${parent.name} as a whole (${fmt(parentWeight)}). A part cannot weigh more than what it is part of: check this weight, or the parent's.`,
        suggestedG: partial ? undefined : decimalSlip(weight, amount, siblingSum, parentWeight),
      });
    } else if (weight * amount > limit) {
      findings.push({
        rule: 'amount_exceeds_parent',
        severity: 'error',
        field: 'amountInParent',
        message: `${amount} × ${fmt(weight)} is ${fmt(weight * amount)}, more than ${parent.name} (${fmt(parentWeight)}). Check the amount or the weight.`,
      });
    } else {
      const total = siblingSum + weight * amount;
      const ratio = total / parentWeight;
      if (ratio > PARTS_OVER_WARNING_RATIO && total - parentWeight > SCALE_SLACK_G) {
        findings.push({
          rule: 'parts_exceed_parent',
          severity: ratio > PARTS_OVER_ERROR_RATIO ? 'error' : 'warning',
          field: 'weight',
          message: `With this weight, the parts of ${parent.name} add up to ${partial ? 'at least ' : ''}${fmt(total)}, ${ratio.toFixed(2)} times its ${fmt(parentWeight)}.`,
          suggestedG: partial ? undefined : decimalSlip(weight, amount, siblingSum, parentWeight),
        });
      }
    }
  }

  const ownParts = product.components ?? [];
  const ownLimit = weight * (1 + PART_OVER_PARENT_TOLERANCE) + SCALE_SLACK_G;
  const heavyPart = ownParts.find(
    (part) => (part.physicalProperties.weight ?? 0) * amountOf(part) > ownLimit,
  );
  if (heavyPart) {
    const partWeight = heavyPart.physicalProperties.weight ?? 0;
    const partAmount = amountOf(heavyPart);
    findings.push({
      rule: partWeight > ownLimit ? 'component_heavier_than_parent' : 'amount_exceeds_parent',
      severity: 'error',
      field: 'weight',
      message: `${heavyPart.name} weighs ${fmt(partWeight * partAmount)}${partAmount > 1 ? ' at its recorded amount' : ''}, more than this record as a whole (${fmt(weight)}). Check this weight, or the part's weight or amount.`,
    });
  }

  const { total: ownSum, partial: ownPartial } = partsSum(ownParts);
  const ownRatio = ownSum / weight;
  if (ownRatio > PARTS_OVER_WARNING_RATIO && ownSum - weight > SCALE_SLACK_G) {
    const power = ownPartial ? undefined : slipPower(ownRatio);
    findings.push({
      rule: 'parts_exceed_parent',
      severity: ownRatio > PARTS_OVER_ERROR_RATIO ? 'error' : 'warning',
      field: 'weight',
      message: `Its parts add up to ${ownPartial ? 'at least ' : ''}${fmt(ownSum)}, ${ownRatio.toFixed(2)} times this weight. Check this weight, or the parts'.`,
      suggestedG: power === undefined ? undefined : Math.round(weight * 10 ** power * 1e6) / 1e6,
    });
  }

  const namesakes = siblings
    .filter((part) => normalizedName(part.name) === normalizedName(product.name))
    .map((part) => part.physicalProperties.weight)
    .filter((w): w is number => w !== undefined && w > 0);
  if (
    namesakes.length >= SIBLINGS_MIN_REFERENCES &&
    Math.max(...namesakes) / Math.min(...namesakes) <= SIBLINGS_AGREE_FACTOR
  ) {
    const sorted = [...namesakes].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const reference =
      sorted.length % 2
        ? (sorted[mid] as number)
        : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
    const power = slipPower(weight / reference);
    if (power !== undefined) {
      findings.push({
        rule: 'unit_slip_siblings',
        severity: 'warning',
        field: 'weight',
        message: `${fmt(weight)} is about ${10 ** Math.abs(power)} times ${power > 0 ? 'more' : 'less'} than the other parts called ${product.name} (${fmt(reference)}). A decimal or unit slip?`,
        suggestedG: Math.round((weight / 10 ** power) * 1e6) / 1e6,
      });
    }
  }
  return findings;
}

/**
 * The error that holds back a save: an error finding on a weight or amount the person changed
 * and has not confirmed. A value already on the record never blocks, so a record holding an
 * old error stays editable; its findings still show.
 */
export function blockingMassFinding(
  product: Product,
  findings: InlineMassFinding[],
  saved: Product | undefined,
): InlineMassFinding | undefined {
  const error = findings.find((finding) => finding.severity === 'error');
  if (!error || product.weightConfirmed) return undefined;
  const changed =
    !saved ||
    saved.physicalProperties.weight !== product.physicalProperties.weight ||
    (saved.amountInParent ?? 1) !== amountOf(product);
  return changed ? error : undefined;
}
