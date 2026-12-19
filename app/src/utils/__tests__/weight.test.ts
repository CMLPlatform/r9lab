import { describe, expect, it } from '@jest/globals';
import { formatMassGrams, formatWeightKg } from '@/utils/weight';

describe('formatWeightKg', () => {
  it.each([
    [0, '0 g'],
    [0.164, '164 g'],
    [0.9994, '999 g'],
    [0.9996, '1.0 kg'],
    [1, '1.0 kg'],
    [1.55, '1.6 kg'],
    [35, '35.0 kg'],
  ])('formats %p kg as %p', (kg, expected) => {
    expect(formatWeightKg(kg)).toBe(expected);
  });
});

describe('formatMassGrams', () => {
  it.each([
    [0, '0 g'],
    [0.00000000042, '4.2E-10 g'],
    [-0.00042, '-0.00042 g'],
    [0.0000012389, '0.00000124 g'],
    [0.123456, '0.123 g'],
    [125.459, '125.46 g'],
  ])('keeps %p readable in grams', (g, expected) => {
    expect(formatMassGrams(g)).toBe(expected);
  });
});
