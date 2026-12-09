import { lazy, Suspense, useCallback, useContext, useId } from 'react';
import { View } from 'react-native';
import { AppText } from '@/components/base/AppText';
import { DocsLink } from '@/components/base/DocsLink';
import { Separator } from '@/components/base/ui/separator';
import LocalizedFloatInput from '@/components/product/LocalizedFloatInput';
import { DATA_COLLECTION_DOCS_PATH } from '@/config';
import {
  MeasurementDraftChangeContext,
  WeightDraftFlushContext,
} from '@/features/products/amountDraftFlush';
import { productSchema } from '@/services/api/validation/productSchema';
import type { PhysicalProperties, Product } from '@/types/Product';
import { heading } from '@/utils/a11y';
import { MassCheckNotice } from './MassCheckNotice';
import { type MassFieldFeedback, massFieldAccessibility } from './massFieldFeedback';

// NOTE: lazy so the SVG cube loads with the measurements, not on every route's first load.
const Cube = lazy(() => import('@/components/product/SVGCube'));

interface Props {
  product: Product;
  editMode: boolean;
  /** Takes one changed dimension; the form owner merges it into the live value. */
  onChangePhysicalProperties?: (patch: Partial<PhysicalProperties>) => void;
  weightFeedback?: MassFieldFeedback;
}

const unitMap = {
  weight: 'g',
  height: 'cm',
  width: 'cm',
  depth: 'cm',
};

const nameMap = {
  weight: 'Weight',
  height: 'Height',
  width: 'Width',
  depth: 'Depth',
};

const physicalPropertyShape = productSchema.shape.physicalProperties.shape;

// Fixed row order: a record whose object is missing keys still reads as a spec
// sheet with blanks.
const PROPERTY_KEYS = [
  'weight',
  'width',
  'height',
  'depth',
] as const satisfies readonly (keyof PhysicalProperties)[];

/** Validation message for one dimension, read off the shared schema. In practice only fires on a literal 0. */
function propertyError(
  propKey: keyof PhysicalProperties,
  value: number | undefined,
): string | undefined {
  return physicalPropertyShape[propKey].safeParse(value).error?.issues[0]?.message;
}

export default function ProductPhysicalProperties({
  product,
  editMode,
  onChangePhysicalProperties,
  weightFeedback,
}: Props) {
  const onChangeProperty = useCallback(
    (key: keyof PhysicalProperties, value: number | undefined) => {
      onChangePhysicalProperties?.({ [key]: value });
    },
    [onChangePhysicalProperties],
  );

  const noticeId = useId();
  const { width, height, depth } = product.physicalProperties;
  // An empty box is not a drawing worth making.
  const hasDimensions = Boolean(width || height || depth);

  return (
    <View>
      <AppText variant="body" {...heading(3)} className="mb-2 font-semibold">
        Measurements
      </AppText>
      {hasDimensions ? (
        <Suspense fallback={null}>
          <Cube
            width={product.physicalProperties.width}
            height={product.physicalProperties.height}
            depth={product.physicalProperties.depth}
            compact={editMode}
          />
        </Suspense>
      ) : null}
      {/* Four labelled boxes do not say which box is which, that centimetres and
          grams are the units, or what an empty field means, and the audience
          runs out past the lab, where none of that is assumed knowledge. The
          guide link below carries the rest. */}
      {editMode ? (
        <AppText variant="caption" className="mb-1 text-muted-foreground">
          Size and weight of the item as it sits in front of you. Leave a field empty if you did not
          measure it.
        </AppText>
      ) : null}
      {PROPERTY_KEYS.map((prop) => (
        <View key={prop}>
          <PhysicalPropertyRow
            propKey={prop}
            product={product}
            editMode={editMode}
            onChangeProperty={onChangeProperty}
            feedbackProps={
              prop === 'weight' && editMode
                ? massFieldAccessibility(noticeId, weightFeedback)
                : undefined
            }
          />
          {prop === 'weight' && editMode && weightFeedback ? (
            <MassCheckNotice descriptionId={noticeId} {...weightFeedback} />
          ) : null}
        </View>
      ))}
      {/* Which dimension is which, and what to do with an item that has no
          meaningful box, is answered in the guide, not guessable from four
          labelled fields. */}
      {editMode ? (
        <DocsLink
          path={DATA_COLLECTION_DOCS_PATH}
          accessibilityLabel="Read the data collection guide"
        >
          How to measure and weigh (guide)
        </DocsLink>
      ) : null}
    </View>
  );
}

function PhysicalPropertyRow({
  propKey,
  product,
  editMode,
  onChangeProperty,
  feedbackProps,
}: {
  propKey: keyof PhysicalProperties;
  product: Product;
  editMode: boolean;
  feedbackProps?: ReturnType<typeof massFieldAccessibility>;
  onChangeProperty: (key: keyof PhysicalProperties, value: number | undefined) => void;
}) {
  const handleChange = useCallback(
    (value: number | undefined) => onChangeProperty(propKey, value),
    [onChangeProperty, propKey],
  );

  const notifyDraft = useContext(MeasurementDraftChangeContext);
  const weightFlushRef = useContext(WeightDraftFlushContext);
  const onWeightDraft = useCallback(
    (dirty: boolean) => notifyDraft('weight', dirty),
    [notifyDraft],
  );
  const value = product.physicalProperties[propKey];

  return (
    <View>
      <Separator />
      <LocalizedFloatInput
        label={nameMap[propKey]}
        value={value}
        unit={unitMap[propKey]}
        editable={editMode}
        onChange={handleChange}
        onDraftChange={propKey === 'weight' ? onWeightDraft : undefined}
        draftFlushRef={editMode && propKey === 'weight' ? weightFlushRef : undefined}
        min={0}
        feedbackProps={feedbackProps}
        error={editMode ? propertyError(propKey, value) : undefined}
      />
    </View>
  );
}
