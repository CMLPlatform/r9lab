import { describe, expect, it } from '@jest/globals';
import { blockingMassFinding, inlineMassFindings } from '@/features/products/massCheck';
import { massCheckedResolver } from '@/features/products/useProductForm';
import type { ProductFormValues } from '@/services/api/validation/productSchema';
import { baseProduct } from '@/test-utils/index';
import type { Product } from '@/types/Product';

// A fictional desk fan: 500 g, of which a 300 g motor, a 120 g base and three blades weigh 481 g.
const part = (id: number, name: string, weight: number | undefined, amount = 1): Product => ({
  ...baseProduct,
  id,
  role: 'component',
  parentID: 10,
  name,
  amountInParent: amount,
  physicalProperties: { ...baseProduct.physicalProperties, weight },
});
const fan: Product = {
  ...baseProduct,
  id: 10,
  name: 'Otter desk fan',
  physicalProperties: { ...baseProduct.physicalProperties, weight: 500 },
  components: [
    part(11, 'Motor', 300),
    part(12, 'Base', 120),
    part(13, 'Blade 1', 20),
    part(14, 'Blade 2', 21),
    part(15, 'Blade 3', 20),
  ],
};
const sibling = (id: number) => fan.components?.find((c) => c.id === id) as Product;
const withWeight = (product: Product, weight: number | undefined, amount?: number): Product => ({
  ...product,
  amountInParent: amount ?? product.amountInParent,
  physicalProperties: { ...product.physicalProperties, weight },
});
const rules = (findings: ReturnType<typeof inlineMassFindings>) =>
  findings.map((f) => [f.rule, f.severity]);

describe('inlineMassFindings', () => {
  it('is quiet for weights that fit the parent and the siblings', () => {
    expect(inlineMassFindings(withWeight(sibling(11), 310), fan)).toEqual([]);
  });

  it('marks the total as partial when a part has no weight or known descendants', () => {
    expect(rules(inlineMassFindings(withWeight(sibling(11), undefined), fan))).toEqual([
      ['parts_total_incomplete', 'info'],
    ]);
  });

  it('calls a part heavier than its parent an error and suggests the decimal slip', () => {
    const [finding] = inlineMassFindings(withWeight(sibling(12), 1200), fan);
    expect(finding).toMatchObject({
      rule: 'component_heavier_than_parent',
      severity: 'error',
      field: 'weight',
      suggestedG: 120,
    });
  });

  it('puts an impossible amount on the amount field', () => {
    expect(inlineMassFindings(withWeight(sibling(11), 300, 4), fan)).toEqual([
      expect.objectContaining({ rule: 'amount_exceeds_parent', field: 'amountInParent' }),
    ]);
  });

  it('warns, then errors, as the parts sum passes the parent', () => {
    // Siblings other than the motor weigh 181 g: 601 g is 1.20 times the fan, 631 g is 1.26.
    expect(rules(inlineMassFindings(withWeight(sibling(11), 420), fan))).toEqual([
      ['parts_exceed_parent', 'warning'],
    ]);
    expect(rules(inlineMassFindings(withWeight(sibling(11), 450), fan))).toEqual([
      ['parts_exceed_parent', 'error'],
    ]);
  });

  it('flags a factor-ten slip against namesake siblings', () => {
    const [finding] = inlineMassFindings(withWeight(sibling(15), 2), fan);
    expect(finding).toMatchObject({
      rule: 'unit_slip_siblings',
      severity: 'warning',
      suggestedG: 20,
    });
  });

  it('keeps a positive suggested weight for subgram namesakes', () => {
    const fine = { ...fan, components: [part(11, 'Dust 1', 1e-8), part(12, 'Dust 2', 1e-8)] };
    const findings = inlineMassFindings(part(13, 'Dust 3', 1e-7), fine);
    expect(findings.find((finding) => finding.rule === 'unit_slip_siblings')?.suggestedG).toBe(
      1e-8,
    );
  });

  it('checks a weight against its own parts', () => {
    expect(rules(inlineMassFindings(withWeight(fan, 90)))).toEqual([
      ['component_heavier_than_parent', 'error'],
      ['parts_exceed_parent', 'error'],
    ]);
  });

  it.each([
    { childWeight: 100, amount: 1, rule: 'component_heavier_than_parent' },
    { childWeight: 55, amount: 2, rule: 'amount_exceeds_parent' },
  ])(
    'blocks a parent edit when a known part crosses its limit ($rule)',
    ({ childWeight, amount, rule }) => {
      const saved = {
        ...withWeight(fan, 200),
        components: [part(11, 'Motor', childWeight, amount)],
      };
      const edited = withWeight(saved, 90);
      expect(blockingMassFinding(edited, inlineMassFindings(edited), saved)).toMatchObject({
        rule,
        field: 'weight',
      });
    },
  );

  it('blocks an overfull subtotal even when a sibling was not weighed', () => {
    const saved = {
      ...withWeight(fan, 200),
      components: [part(11, 'Motor', 70), part(12, 'Base', 60), part(13, 'Blade', undefined)],
    };
    const edited = withWeight(saved, 100);
    expect(blockingMassFinding(edited, inlineMassFindings(edited), saved)).toMatchObject({
      rule: 'parts_exceed_parent',
      field: 'weight',
      message: expect.stringContaining('at least'),
    });
  });

  it('counts a changed amount for an unweighed assembly through its children', () => {
    const assembly = { ...part(11, 'Motor', undefined), components: [part(14, 'Coil', 40, 2)] };
    const parent = { ...withWeight(fan, 100), components: [assembly] };
    const edited = { ...assembly, amountInParent: 2 };
    expect(
      blockingMassFinding(edited, inlineMassFindings(edited, parent, 'amountInParent'), assembly),
    ).toMatchObject({
      rule: 'parts_exceed_parent',
      field: 'amountInParent',
      message: expect.stringContaining('160 g'),
    });
  });

  it('counts known siblings toward a component edit even when another sibling is not weighed', () => {
    const motor = part(11, 'Motor', 40);
    const parent = {
      ...withWeight(fan, 100),
      components: [motor, part(12, 'Base', 60), part(13, 'Blade', undefined)],
    };
    const edited = withWeight(motor, 70);
    expect(blockingMassFinding(edited, inlineMassFindings(edited, parent), motor)).toMatchObject({
      rule: 'parts_exceed_parent',
      field: 'weight',
    });
  });

  it('warns on weights below a scale reading or over a tonne', () => {
    expect(rules(inlineMassFindings(withWeight(baseProduct, 0.0001)))).toEqual([
      ['weight_too_small', 'warning'],
    ]);
    expect(rules(inlineMassFindings(withWeight(baseProduct, 2_000_000)))).toEqual([
      ['weight_too_large', 'warning'],
    ]);
  });
});

describe('blockingMassFinding', () => {
  const typed = withWeight(sibling(12), 1200);
  const findings = inlineMassFindings(typed, fan);

  it('blocks a changed weight that is impossible', () => {
    expect(blockingMassFinding(typed, findings, sibling(12))?.rule).toBe(
      'component_heavier_than_parent',
    );
  });

  it('never blocks a stored value, so an old record stays editable', () => {
    expect(blockingMassFinding(typed, findings, typed)).toBeUndefined();
  });

  it('lets a confirmed weight through', () => {
    expect(blockingMassFinding({ ...typed, weightConfirmed: true }, findings, sibling(12))).toBe(
      undefined,
    );
  });

  it('does not block on warnings', () => {
    const slip = withWeight(sibling(15), 2);
    expect(blockingMassFinding(slip, inlineMassFindings(slip, fan), sibling(15))).toBeUndefined();
  });
});

describe('massCheckedResolver', () => {
  const resolve = (product: Product, saved: Product) =>
    massCheckedResolver(
      product as ProductFormValues,
      { parent: fan, saved },
      {
        fields: {},
        shouldUseNativeValidation: false,
      },
    );

  it('holds back a changed impossible weight as a weight field error', async () => {
    const result = await resolve(withWeight(sibling(12), 1200), sibling(12));
    expect(result.errors.physicalProperties).toMatchObject({ weight: { type: 'mass' } });
  });

  it('lets the same weight through once confirmed', async () => {
    const confirmed = { ...withWeight(sibling(12), 1200), weightConfirmed: true };
    const result = await resolve(confirmed, sibling(12));
    expect(result.errors).toEqual({});
  });
});
