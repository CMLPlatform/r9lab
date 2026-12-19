import type { InlineMassFinding } from '@/features/products/massCheck';
import type { Product } from '@/types/Product';
import { describedBy } from '@/utils/a11y';

import { formatMassGrams } from '@/utils/weight';

export function findingLead(finding: InlineMassFinding) {
  if (finding.severity === 'info') return '';
  if (finding.severity === 'warning') return 'Check the measurement. ';
  return finding.field === 'amountInParent' ? 'Check the amount. ' : 'Check this weight. ';
}

export function findingDetail(finding: InlineMassFinding) {
  return finding.suggestedG === undefined
    ? finding.message
    : `${finding.message} Could the scale reading be ${formatMassGrams(finding.suggestedG)}?`;
}

export function findingDescription(findings: InlineMassFinding[]) {
  return findings.map((finding) => findingLead(finding) + findingDetail(finding)).join(' ');
}

export type MassFieldFeedback = {
  findings: InlineMassFinding[];
  blocked: boolean;
  confirmed: boolean;
  confirmLabel: string;
  onConfirm?: (confirmed: boolean) => void;
};

export function feedbackForField(
  field: InlineMassFinding['field'],
  findings: InlineMassFinding[],
  blockingField: InlineMassFinding['field'] | undefined,
  product: Product,
  onConfirm?: (confirmed: boolean) => void,
): MassFieldFeedback | undefined {
  const local = findings.filter((finding) => finding.field === field);
  if (!local.length) return undefined;
  // One switch for the record's weight and amount. Keep it with the blocking field
  // when both fields have findings.
  const confirmField =
    blockingField ?? findings.find((finding) => finding.severity !== 'info')?.field;
  return {
    findings: local,
    blocked: blockingField === field,
    confirmed: product.weightConfirmed === true,
    confirmLabel:
      product.role === 'component' ? 'I checked the weight and amount' : 'I checked the weight',
    onConfirm:
      confirmField === field && !findings.some((finding) => finding.rule === 'parent_pending')
        ? onConfirm
        : undefined,
  };
}

export function massFieldAccessibility(id: string, feedback?: MassFieldFeedback) {
  return feedback
    ? {
        ...describedBy(id, true, { invalid: feedback.blocked }),
        accessibilityHint: findingDescription(feedback.findings),
      }
    : {};
}
