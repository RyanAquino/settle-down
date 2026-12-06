import { prepareScan } from '@/utils/scan-request';
import { useCameraPermissions } from 'expo-camera';
import { useState, useRef, useEffect, useCallback } from 'react';
import { StyleSheet, Text, View, Alert, AppState, Linking } from 'react-native';
import { router, useLocalSearchParams, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';
import { CameraSession } from '@/components/camera-session';
import { theme } from '@/utils/theme';
import { Entrance, PressableScale } from '@/components/motion';
import { usePermissionRequestSettled } from '@/utils/permissions';

const scanPhoto = (photoUri: string, fromLibrary: boolean) =>
  router.push(prepareScan(fromLibrary ? { photoUri, fromLibrary } : { photoUri }));

type CameraProps = {
  onPhoto?: (photoUri: string, fromLibrary: boolean) => void;
  onClose?: () => void;
};

const noLibrary = () => Promise.resolve();
const noCapture = () => {};

// The home screen scans each photo it takes. A screen retaking a photo passes
// `onPhoto` to receive it instead, and `onClose` to offer a way back.
export default function CameraScreen(props: CameraProps) {
  // On the first launch the permission prompts cover this screen. It waits for their
  // answers, so nothing behind them can be pressed and the camera never shows a
  // permission read before the camera prompt was answered. Its controls show behind
  // the prompts, so answering them brings in only the camera feed.
  const settled = usePermissionRequestSettled();
  if (!settled) {
    return (
      <View style={styles.container}>
        <CameraSession live={false} onPickFromLibrary={noLibrary} onCapture={noCapture} />
        {props.onClose && <CloseButton onClose={props.onClose} />}
      </View>
    );
  }
  return <ReceiptCamera {...props} />;
}

function CloseButton({ onClose }: { onClose: () => void }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.closeOverlay, { top: insets.top + 10 }]}>
      <PressableScale style={styles.closeButton} haptic="light" onPress={onClose}>
        <Text style={styles.closeButtonText}>Close</Text>
      </PressableScale>
    </View>
  );
}

function ReceiptCamera({ onPhoto = scanPhoto, onClose }: CameraProps) {
  // Read once the first-launch request has its answer. The app never asks again:
  // without access, the only way to turn the camera on is Settings.
  const [permission, , refreshPermission] = useCameraPermissions();
  const [isFocused, setIsFocused] = useState(false);
  const [appState, setAppState] = useState(AppState.currentState);
  const pickingFromLibrary = useRef(false);
  const params = useLocalSearchParams();

  useFocusEffect(
    useCallback(() => {
      setIsFocused(true);
      return () => setIsFocused(false);
    }, []),
  );

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      setAppState(state);
      if (state === 'active') void refreshPermission().catch(() => {});
    });
    return () => subscription.remove();
  }, [refreshPermission]);

  useEffect(() => {
    if (params.message) Alert.alert('Saved', params.message as string);
    if (params.error) Alert.alert('Error', params.error as string);
  }, [params.message, params.error]);

  const pickFromLibrary = async () => {
    if (pickingFromLibrary.current) return;
    pickingFromLibrary.current = true;
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 1,
        selectionLimit: 1,
      });

      if (!result.canceled && result.assets && result.assets[0]) {
        onPhoto(result.assets[0].uri, true);
      }
    } catch {
      Alert.alert('Error', 'Failed to pick photo from library. Please try again.');
    } finally {
      pickingFromLibrary.current = false;
    }
  };

  const close = onClose ? <CloseButton onClose={onClose} /> : null;

  if (permission && !permission.granted) {
    return (
      <View style={[styles.container, styles.permissionWrap]}>
        {close}
        <Entrance distance={16}>
          <Text style={styles.permissionTitle}>Camera access</Text>
        </Entrance>
        <Entrance delay={80} distance={16}>
          <Text style={styles.permissionBody}>
            Turn on camera access in Settings to take a receipt photo, or choose one from your
            library.
          </Text>
        </Entrance>
        <Entrance delay={160} distance={16}>
          <PressableScale
            testID="open-camera-settings"
            style={styles.permissionBtn}
            haptic="medium"
            onPress={() => void Linking.openSettings()}
          >
            <Text style={styles.permissionBtnText}>Open settings</Text>
          </PressableScale>
        </Entrance>
        <PressableScale
          testID="pick-receipt"
          accessibilityLabel="Pick from library"
          style={styles.libraryButton}
          onPress={() => void pickFromLibrary()}
        >
          <Text style={styles.libraryButtonText}>Pick from library</Text>
        </PressableScale>
      </View>
    );
  }

  // The controls stay while the permission loads or the screen is away, so only the
  // feed comes and goes. A new key gives every return a fresh session.
  const live = permission?.granted === true && isFocused && appState === 'active';
  return (
    <View style={styles.container}>
      <CameraSession
        key={live ? 'live' : 'idle'}
        live={live}
        onPickFromLibrary={pickFromLibrary}
        onCapture={(photoUri) => onPhoto(photoUri, false)}
      />
      {close}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  // Matches the home screen's Inbox pill, in the same place.
  closeOverlay: { position: 'absolute', left: 16, zIndex: 1 },
  closeButton: {
    backgroundColor: 'rgba(255,255,255,0.92)',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
  },
  closeButtonText: { color: theme.ink, fontSize: 13, fontWeight: '600', letterSpacing: -0.1 },
  // permission state
  permissionWrap: {
    backgroundColor: theme.bg,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  permissionTitle: {
    fontSize: 22,
    fontWeight: '600',
    color: theme.ink,
    marginBottom: 8,
  },
  permissionBody: {
    fontSize: 15,
    color: theme.inkMuted,
    textAlign: 'center',
    marginBottom: 24,
    lineHeight: 22,
  },
  libraryButton: { paddingHorizontal: 20, paddingVertical: 14 },
  libraryButtonText: { color: theme.ink, fontSize: 15, fontWeight: '600' },
  permissionBtn: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 999,
    backgroundColor: theme.ink,
  },
  permissionBtnText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
});
