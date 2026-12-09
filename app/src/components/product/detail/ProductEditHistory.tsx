import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { View } from 'react-native';
import { AppText } from '@/components/base/AppText';
import { ErrorState } from '@/components/base/ErrorState';
import { useAuth } from '@/context/auth';
import { getRevisions } from '@/services/api/products';
import type { ApiProductRevision } from '@/types/api';
import type { Product } from '@/types/Product';
import { getErrorMessage } from '@/utils/errors';

const FIELD_LABELS: Record<string, string> = {
  name: 'name',
  description: 'description',
  brand: 'brand',
  model: 'model',
  product_type_id: 'type',
  amount_in_parent: 'amount',
  weight_g: 'weight',
  height_cm: 'height',
  width_cm: 'width',
  depth_cm: 'depth',
  circularity_properties: 'circularity',
};

function editorLabel(revision: ApiProductRevision): string {
  if (revision.editor_username) return revision.editor_username;
  return revision.by_moderator ? 'A moderator' : 'Unknown editor';
}

function weightChange(revision: ApiProductRevision): string | undefined {
  if (!revision.changed_fields.includes('weight_g')) return;
  const weight = revision.snapshot?.weight_g;
  if (weight === null) return 'Weight cleared';
  if (typeof weight === 'number' && Number.isFinite(weight) && weight > 0) {
    return `Weight saved: ${weight} g`;
  }
}

function RevisionRow({ revision }: { revision: ApiProductRevision }) {
  const fields = revision.changed_fields
    .map((field) => FIELD_LABELS[field] ?? field.replaceAll('_', ' '))
    .join(', ');
  const weight = weightChange(revision);
  return (
    <View className="gap-0.5 py-1">
      <AppText variant="caption" className="text-muted-foreground">
        {new Date(revision.created_at).toLocaleDateString()} · {editorLabel(revision)}
      </AppText>
      <AppText variant="data">{fields ? `Changed ${fields}` : 'No field changes'}</AppText>
      {weight ? <AppText variant="data">{weight}</AppText> : null}
    </View>
  );
}

/** The edit list under "Last updated": time, editor and changed fields, newest first. */
export default function ProductEditHistory({ product }: { product: Product }) {
  const id = product.id;
  // The viewer decides what the server returns (values for the owner and admins only).
  const { user, isLoading: checkingViewer, retrySession } = useAuth();
  const viewerID = user?.id;
  const adminAccess = user?.isSuperuser && user.mfaEnabled;
  const query = useQuery({
    queryKey: ['revisions', product.role, id, product.version, viewerID, adminAccess] as const,
    queryFn: () => getRevisions(id as number, product.role, viewerID !== undefined),
    enabled: typeof id === 'number' && !checkingViewer,
  });
  const retry = useCallback(() => void query.refetch(), [query]);

  if (retrySession) {
    return (
      <ErrorState
        compact
        title="Couldn't confirm your session"
        message="Check your connection and try again to view edit history."
        onRetry={retrySession}
      />
    );
  }
  if (!checkingViewer && query.isError) {
    return (
      <ErrorState
        compact
        title="Couldn't load the edit history"
        message={getErrorMessage(query.error, 'Check your connection and try again.')}
        onRetry={retry}
      />
    );
  }
  if (checkingViewer || !query.data) {
    return (
      <View testID="edit-history-loading" role="status" accessibilityLiveRegion="polite">
        <AppText variant="caption">Loading edits…</AppText>
      </View>
    );
  }
  const { items, total } = query.data;
  return (
    <View testID="edit-history" accessibilityLabel="Edit history">
      {items.length === 0 ? (
        <AppText variant="caption">
          No edits recorded. Edits made before edit history was added are not listed.
        </AppText>
      ) : (
        items.map((revision) => <RevisionRow key={revision.id} revision={revision} />)
      )}
      {total > items.length ? (
        <AppText variant="caption" className="text-muted-foreground">
          Showing the latest {items.length} of {total} edits.
        </AppText>
      ) : null}
    </View>
  );
}
