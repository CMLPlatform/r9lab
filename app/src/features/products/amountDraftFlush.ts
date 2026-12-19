import { createContext, type RefObject } from 'react';

/**
 * AmountChip keeps a typed-but-unblurred amount in draft state (ProductTags.tsx).
 * In RN, Save can fire before the input blurs, so saveAndExit calls this
 * synchronously to flush any pending draft.
 *
 * Returns the changed amount without calling the blur-save handler, or undefined.
 */
export type AmountDraftFlush = () => number | undefined;

export const AmountDraftFlushContext = createContext<RefObject<AmountDraftFlush | null> | null>(
  null,
);

/** An empty input clears the weight. An absent draft leaves the recorded weight alone. */
export type WeightDraftFlush = () => { value: number | undefined } | undefined;

export const WeightDraftFlushContext = createContext<RefObject<WeightDraftFlush | null> | null>(
  null,
);

export type MeasurementDraftChange = (field: 'weight' | 'amountInParent', dirty: boolean) => void;

export const MeasurementDraftChangeContext = createContext<MeasurementDraftChange>(() => {});
