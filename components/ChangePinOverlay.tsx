import type { NativeKey } from '../i18n/nativeMessage';
import { t } from '../i18n';
import { useNativeLanguage } from '../i18n/useNativeLanguage';
import React, { useState, useRef, useEffect } from 'react';
import {
  BackHandler,
  View,
  Text,
  type TextInput,
  TouchableOpacity,
  StyleSheet,
  KeyboardAvoidingView,
  ScrollView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { PinBoxInput, PIN_MIN_LENGTH, PIN_MAX_LENGTH } from './PinBoxInput';
import type { NativePalette } from '../constants/Theme';
import { createThemed, createThemedStyles } from '../theme/useAppTheme';

// Colours come from the theme tables (constants/Theme.ts), as in the web wallet.
function colorsFor(p: NativePalette) {
  return {
    overlay: p.scrim,
    card: p.card,
    input: p.elevated,
    divider: p.border,
    textPrimary: p.foreground,
    textSecondary: p.mutedForeground,
    textTertiary: p.tertiary,
    brandBlue: p.primary,
    brandBlueForeground: p.primaryForeground,
    red: p.destructive,
    disabledPrimary: p.disabledPrimary,
  };
}
const useC = createThemed(colorsFor);

interface ChangePinOverlayProps {
  visible: boolean;
  onSubmit: (currentPin: string, newPin: string) => void;
  onCancel: () => void;
}

interface PinFieldProps {
  label: string;
  value: string;
  onChangeText: (v: string) => void;
  inputRef: React.RefObject<TextInput | null>;
  onFilled?: () => void;
  onSubmitEditing?: () => void;
}

function PinField({ label, value, onChangeText, inputRef, onFilled, onSubmitEditing }: PinFieldProps) {
  const styles = useStyles();
  return (
    <View style={styles.fieldWrap}>
      <Text style={styles.label}>{label}</Text>
      <PinBoxInput
        value={value}
        onChangeText={onChangeText}
        inputRef={inputRef}
        accessibilityLabel={label}
        onFilled={onFilled}
        onSubmitEditing={onSubmitEditing}
      />
    </View>
  );
}

// Rendered inside the screen that owns it. A Fabric Modal presented right after
// the Face ID sheet can be refused by UIKit without any error, which left
// Change PIN with no dialog.
export const ChangePinOverlay: React.FC<ChangePinOverlayProps> = ({ visible, onSubmit, onCancel }) => {
  useNativeLanguage();
  const C = useC();
  const styles = useStyles();
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [error, setError] = useState<NativeKey | null>(null);
  const currentPinRef = useRef<TextInput>(null);
  const newPinRef = useRef<TextInput>(null);
  const confirmPinRef = useRef<TextInput>(null);
  const [previousVisible, setPreviousVisible] = useState(visible);

  if (visible !== previousVisible) {
    setPreviousVisible(visible);
    if (visible) {
      setCurrentPin('');
      setNewPin('');
      setConfirmPin('');
      setError(null);
    }
  }

  useEffect(() => {
    if (visible) {
      const timerId = setTimeout(() => currentPinRef.current?.focus(), 120);
      return () => clearTimeout(timerId);
    }
    return undefined;
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onCancel();
      return true;
    });
    return () => subscription.remove();
  }, [visible, onCancel]);

  const isValidPin = (pin: string): boolean =>
    pin.length >= PIN_MIN_LENGTH && pin.length <= PIN_MAX_LENGTH && /^\d+$/.test(pin);

  const isFormValid = (): boolean =>
    isValidPin(currentPin) &&
    isValidPin(newPin) &&
    isValidPin(confirmPin) &&
    newPin === confirmPin &&
    newPin !== currentPin;

  const handlePinChange = (text: string, setter: (value: string) => void) => {
    setter(text);
    setError(null);
  };

  const handleSubmit = () => {
    if (!isValidPin(currentPin)) {
      setError('pin.currentFormat');
      currentPinRef.current?.focus();
      return;
    }
    if (!isValidPin(newPin)) {
      setError('pin.newFormat');
      newPinRef.current?.focus();
      return;
    }
    if (newPin !== confirmPin) {
      setError('pin.mismatch');
      confirmPinRef.current?.focus();
      return;
    }
    if (newPin === currentPin) {
      setError('pin.different');
      newPinRef.current?.focus();
      return;
    }
    onSubmit(currentPin, newPin);
  };

  if (!visible) return null;

  return (
    <View style={styles.root}>
      {/* Android no longer makes the window smaller for the keyboard, so both phones need the padding. */}
      <KeyboardAvoidingView behavior="padding" style={styles.overlay}>
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <View style={styles.card}>
            <View style={styles.tileWrap}>
              <View style={styles.tile}>
                <Ionicons name="keypad" size={22} color={C.brandBlueForeground} />
              </View>
            </View>
            <Text style={styles.title}>{t('settings.changePin')}</Text>
            <Text style={styles.message}>
              {t('pin.changeHint', { min: PIN_MIN_LENGTH, max: PIN_MAX_LENGTH })}
            </Text>

            <PinField
              label={t('pin.current')}
              value={currentPin}
              onChangeText={(t) => handlePinChange(t, setCurrentPin)}
              inputRef={currentPinRef}
              onFilled={() => newPinRef.current?.focus()}
              onSubmitEditing={() => newPinRef.current?.focus()}
            />

            <PinField
              label={t('pin.new')}
              value={newPin}
              onChangeText={(t) => handlePinChange(t, setNewPin)}
              inputRef={newPinRef}
              onFilled={() => confirmPinRef.current?.focus()}
              onSubmitEditing={() => confirmPinRef.current?.focus()}
            />

            <PinField
              label={t('pin.confirmNew')}
              value={confirmPin}
              onChangeText={(t) => handlePinChange(t, setConfirmPin)}
              inputRef={confirmPinRef}
              onSubmitEditing={handleSubmit}
            />

            {error ? <Text style={styles.error}>{t(error, { min: PIN_MIN_LENGTH, max: PIN_MAX_LENGTH })}</Text> : null}

            <View style={styles.buttonRow}>
              <TouchableOpacity
                style={[styles.button, styles.cancelButton]}
                onPress={onCancel}
                activeOpacity={0.7}
              >
                <Text style={styles.cancelButtonText}>{t('common.cancel')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.button,
                  styles.submitButton,
                  !isFormValid() && styles.submitButtonDisabled,
                ]}
                onPress={handleSubmit}
                activeOpacity={0.8}
                disabled={!isFormValid()}
              >
                <Text
                  style={[
                    styles.submitButtonText,
                    !isFormValid() && styles.submitButtonTextDisabled,
                  ]}
                >
                  {t('settings.changePin')}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
};

const useStyles = createThemedStyles((p) => {
  const C = colorsFor(p);
  return {
  root: {
    ...StyleSheet.absoluteFill,
    zIndex: 1000,
    elevation: 1000,
  },
  overlay: {
    flex: 1,
    backgroundColor: C.overlay,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    backgroundColor: C.card,
    borderRadius: 18,
    padding: 22,
    width: '100%',
    maxWidth: 340,
  },
  tileWrap: {
    alignItems: 'center',
    marginBottom: 14,
  },
  tile: {
    width: 44,
    height: 44,
    borderRadius: 11,
    backgroundColor: C.brandBlue,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 19,
    fontWeight: '700',
    color: C.textPrimary,
    textAlign: 'center',
    marginBottom: 6,
  },
  message: {
    fontSize: 13,
    color: C.textSecondary,
    textAlign: 'center',
    lineHeight: 18,
    marginBottom: 16,
  },
  fieldWrap: {
    marginTop: 14,
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    color: C.textSecondary,
    marginBottom: 8,
    marginLeft: 4,
    letterSpacing: 0.2,
  },
  error: {
    color: C.red,
    fontSize: 12,
    textAlign: 'center',
    marginTop: 14,
  },
  buttonRow: {
    flexDirection: 'row',
    marginTop: 22,
    gap: 10,
  },
  button: {
    flex: 1,
    paddingVertical: 13,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelButton: {
    backgroundColor: C.input,
  },
  submitButton: {
    backgroundColor: C.brandBlue,
  },
  submitButtonDisabled: {
    backgroundColor: C.disabledPrimary,
    opacity: 0.6,
  },
  cancelButtonText: {
    color: C.textPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
  submitButtonText: {
    color: C.brandBlueForeground,
    fontSize: 16,
    fontWeight: '700',
  },
  submitButtonTextDisabled: {
    color: C.textTertiary,
  },
  };
});

export default ChangePinOverlay;
