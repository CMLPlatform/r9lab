const kgFormat = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

/** A total weight for display: whole grams below 1 kg ("164 g"), else kg to one decimal ("1.6 kg"). */
export function formatWeightKg(kg: number): string {
  const grams = Math.round(kg * 1000);
  return grams < 1000 ? `${grams} g` : `${kgFormat.format(grams / 1000)} kg`;
}

const massGrams = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const subgram = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 });
const traceGrams = new Intl.NumberFormat(undefined, {
  notation: 'scientific',
  maximumSignificantDigits: 3,
});

/** Mass-check readings stay in grams so a part and its parent share the same unit. */
export function formatMassGrams(g: number): string {
  const magnitude = Math.abs(g);
  if (magnitude > 0 && magnitude < 0.000001) return `${traceGrams.format(g)} g`;
  return `${(magnitude > 0 && magnitude < 1 ? subgram : massGrams).format(g)} g`;
}
