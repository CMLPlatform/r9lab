import {
  type Ref,
  useCallback,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type RN from 'react-native';
import { Platform, Pressable, View } from 'react-native';
import { AppText } from '@/components/base/AppText';
import { FormFieldError } from '@/components/base/FormField';
import { TextInput } from '@/components/base/TextInput';
import { MIN_TAP_TARGET, radius } from '@/constants';
import { describedBy } from '@/utils/a11y';
import { decimalSeparatorFor, parseLocalizedFloat } from '@/utils/locale';

interface LocalizedFloatInputProps {
  value: number | undefined;
  /** Called on blur with the parsed value. */
  onChange?: (value: number | undefined) => void;
  /**
   * Called on every accepted keystroke with the raw text; parse it with `parseLocalizedFloat`
   * and `decimalSeparatorFor()`.
   * For a form whose submit button can be pressed while the field still has focus.
   */
  onChangeText?: (text: string) => void;
  /** Tracks accepted edits still waiting for blur to commit them. */
  onDraftChange?: (dirty: boolean) => void;
  /** Save may consume a focused draft before the native field blurs. */
  draftFlushRef?: Ref<() => { value: number | undefined } | undefined>;
  editable?: boolean;
  placeholder?: string;
  unit?: string;
  label?: string;
  min?: number;
  style?: object;
  /** Validation message for the current value; rendered and linked to the input. */
  error?: string;
  /** Description supplied by a field-specific check shown beside the input. */
  feedbackProps?: Partial<RN.TextInputProps>;
}

// The locale is fixed for the session.
const DECIMAL_SEPARATOR = decimalSeparatorFor();
const DECIMAL_PATTERN = new RegExp(`^\\d*[${DECIMAL_SEPARATOR.replace('.', '\\.')}]?\\d*$`);

/** Number to localized display format. */
function toLocalizedString(value: number | undefined, decimalSeparator: string): string {
  if (value === undefined) return '';
  const standardString = value.toString();
  return decimalSeparator === '.' ? standardString : standardString.replace('.', decimalSeparator);
}

// Read mode renders the Spec Row (DESIGN.md), not a disabled input, which
// reads as a form control to assistive tech.
function ReadOnlySpecRow({
  label,
  value,
  unit,
}: {
  label: string;
  value: number | undefined;
  unit: string | undefined;
}) {
  return (
    <View className="px-4 py-2">
      <AppText variant="eyebrow" className="text-manila">
        {label}
      </AppText>
      <AppText variant="data">
        {value === undefined
          ? '—'
          : `${toLocalizedString(value, DECIMAL_SEPARATOR)} ${unit ?? ''}`.trim()}
      </AppText>
    </View>
  );
}

const inputStyle: RN.TextStyle = {
  textAlign: Platform.OS === 'web' ? 'right' : undefined,
  height: MIN_TAP_TARGET,
  paddingHorizontal: 10,
  marginVertical: 2,
  borderRadius: radius.control,
};

// No inline outline: it would hide the global focus ring.
const webOnlyInputStyle =
  Platform.OS === 'web' ? ({ fieldSizing: 'content' } as unknown as RN.TextStyle) : undefined;

export default function LocalizedFloatInput({
  value,
  onChange,
  onChangeText,
  onDraftChange,
  draftFlushRef,
  editable = true,
  placeholder = 'e.g. 12',
  unit,
  label,
  min = 0,
  style,
  error,
  feedbackProps,
}: LocalizedFloatInputProps) {
  const textInput = useRef<RN.TextInput>(null);
  const pendingText = useRef<{ raw: string; basedOn: number | undefined } | null>(null);
  const errorId = useId();
  const normalizedValue = value == null || Number.isNaN(value) ? undefined : value;
  const [text, setText] = useState(() => toLocalizedString(normalizedValue, DECIMAL_SEPARATOR));

  // A fresh committed value replaces the local draft.
  const [syncedValue, setSyncedValue] = useState(normalizedValue);
  if (normalizedValue !== syncedValue) {
    setSyncedValue(normalizedValue);
    setText(toLocalizedString(normalizedValue, DECIMAL_SEPARATOR));
  }

  useLayoutEffect(() => {
    if (pendingText.current && pendingText.current.basedOn !== normalizedValue) {
      pendingText.current = null;
      onDraftChange?.(false);
    }
  }, [normalizedValue, onDraftChange]);

  const onPress = () => {
    if (editable) textInput.current?.focus();
  };

  const takeDraft = useCallback(() => {
    const raw = draftFlushRef ? pendingText.current?.raw : text;
    if (raw === undefined) return undefined;
    pendingText.current = null;
    onDraftChange?.(false);
    if (!raw.trim()) return { value: undefined };
    const number = parseLocalizedFloat(raw, DECIMAL_SEPARATOR);
    if (number !== undefined && number >= min) return { value: number };
    setText(toLocalizedString(normalizedValue, DECIMAL_SEPARATOR));
    return undefined;
  }, [draftFlushRef, text, onDraftChange, min, normalizedValue]);
  useImperativeHandle(draftFlushRef, () => takeDraft, [takeDraft]);
  const handleBlur = () => {
    const draft = takeDraft();
    if (draft) onChange?.(draft.value);
  };

  const handleChangeText = (s: string) => {
    if (s !== text && DECIMAL_PATTERN.test(s)) {
      pendingText.current = { raw: s, basedOn: normalizedValue };
      setText(s);
      onDraftChange?.(s !== toLocalizedString(normalizedValue, DECIMAL_SEPARATOR));
      onChangeText?.(s);
    }
  };

  const inputContent = (
    <>
      <TextInput
        style={[inputStyle, style, webOnlyInputStyle]}
        value={text}
        onChangeText={handleChangeText}
        onBlur={handleBlur}
        keyboardType={'decimal-pad'}
        placeholder={placeholder}
        editable={editable}
        ref={textInput}
        accessibilityLabel={label}
        {...feedbackProps}
        {...describedBy(errorId, Boolean(error))}
      />
      {unit ? (
        <AppText
          variant="label"
          // minWidth, not width: a fixed box clips "mm³" at large text sizes.
          style={{
            fontWeight: 'bold',
            minWidth: 30,
            flexShrink: 0,
          }}
        >
          {unit}
        </AppText>
      ) : null}
    </>
  );

  if (label && !editable) {
    return <ReadOnlySpecRow label={label} value={normalizedValue} unit={unit} />;
  }

  // FormFieldError renders nothing without a message.
  if (label) {
    return (
      <View>
        <Pressable
          // A label hit-area that focuses the input, not a control of its own:
          // no role, no tab stop, so the textbox inside stays the one interactive.
          accessible={false}
          tabIndex={-1}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            paddingHorizontal: 15,
            gap: 2,
          }}
          onPress={onPress}
        >
          <AppText
            variant="body"
            style={{
              flexGrow: 2,
            }}
          >
            {label}
          </AppText>
          {inputContent}
        </Pressable>
        <FormFieldError errorId={errorId} message={error} style={{ paddingHorizontal: 15 }} />
      </View>
    );
  }

  return (
    <View>
      <Pressable accessible={false} tabIndex={-1} onPress={onPress}>
        {inputContent}
      </Pressable>
      <FormFieldError errorId={errorId} message={error} />
    </View>
  );
}
