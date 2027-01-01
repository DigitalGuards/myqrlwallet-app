import { i18n, t } from '../i18n';
import { useNativeLanguage } from '../i18n/useNativeLanguage';
import React, { useState, useCallback, useLayoutEffect } from 'react';
import {
  StyleSheet,
  View,
  Text,
  TouchableOpacity,
  Alert,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import DAppConnectionStore, { type DAppConnectionRecord } from '../services/DAppConnectionStore';
import NativeBridge from '../services/NativeBridge';
import Logger from '../services/Logger';
import { formatQrlAddressFingerprint } from '../services/QrlAddress';
import type { NativePalette } from '../constants/Theme';
import { createThemed, createThemedStyles } from '../theme/useAppTheme';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Colours come from the theme tables (constants/Theme.ts).
function colorsFor(p: NativePalette) {
  return {
    bg: p.background,
    card: p.card,
    divider: p.border,
    textPrimary: p.foreground,
    textSecondary: p.mutedForeground,
    textTertiary: p.tertiary,
    chevron: p.tertiary,
    brandBlue: p.primary,
    green: p.success,
    red: p.destructive,
    gray: p.tertiary,
    blue: '#3b82f6',
  };
}
const useC = createThemed(colorsFor);

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function absoluteTime(ts: number): string {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '-';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const englishDate = sameYear
    ? `${MONTHS[d.getMonth()]} ${d.getDate()}`
    : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
  const date = i18n.language === 'en' ? englishDate : new Intl.DateTimeFormat(i18n.language, {
    day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }),
  }).format(d);
  return t('dapps.dateTime', { date, time: `${pad(d.getHours())}:${pad(d.getMinutes())}` });
}

function relativeTime(ts: number, now: number): string {
  if (!Number.isFinite(new Date(ts).getTime())) return '-';
  const diff = now - ts;
  if (diff < 60_000) return t('dapps.justNow');
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return t('dapps.minutesAgo', { count: minutes });
  const hours = Math.floor(diff / 3_600_000);
  if (hours < 24) return t('dapps.hoursAgo', { count: hours });
  const days = Math.floor(diff / 86_400_000);
  if (days === 1) return t('dapps.yesterday');
  if (days < 7) return t('dapps.daysAgo', { count: days });
  return absoluteTime(ts);
}

function hostname(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname + (u.port ? `:${u.port}` : '');
  } catch {
    return url;
  }
}

/** Animated pulsing dot for live connections. */
function PulsingDot({ active }: { active: boolean }) {
  const C = useC();
  const color = active ? C.green : C.gray;
  return (
    <View style={[pulseStyles.container, { backgroundColor: `${color}33` }]}>
      {active && <View style={[pulseStyles.ping, { backgroundColor: color }]} />}
      <View style={[pulseStyles.dot, { backgroundColor: active ? color : `${color}bb` }]} />
    </View>
  );
}

const pulseStyles = StyleSheet.create({
  container: {
    width: 10,
    height: 10,
    borderRadius: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ping: {
    position: 'absolute',
    width: 14,
    height: 14,
    borderRadius: 7,
    opacity: 0.25,
  },
  dot: {
    position: 'absolute',
    width: 10,
    height: 10,
    borderRadius: 5,
  },
});

/** Here now, away but remembered by the wallet, or over. */
type Place = 'active' | 'remembered' | 'ended';

const WHEN = {
  active: 'dapps.connected',
  remembered: 'dapps.lastHere',
  ended: 'dapps.disconnected',
} as const;

const ACTION = {
  active: 'common.disconnect',
  remembered: 'dapps.forget',
  ended: 'common.remove',
} as const;

interface ConnectionRowProps {
  record: DAppConnectionRecord;
  place: Place;
  now: number;
  onAction: (channelId: string, place: Place) => void;
}

function ConnectionRow({ record, place, now, onAction }: ConnectionRowProps) {
  useNativeLanguage();
  const C = useC();
  const styles = useStyles();
  const isActive = place === 'active';
  const ts = isActive
    ? record.connectedAt
    : (record.disconnectedAt ?? record.awaySince ?? record.connectedAt);
  const rel = relativeTime(ts, now);
  const abs = absoluteTime(ts);
  const tileColor = isActive ? C.green : C.gray;

  const revealConnectedAccount = () => {
    if (!record.connectedAccount) return;
    const address = record.connectedAccount;
    Alert.alert(t('dapps.account'), address, [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('dapps.copyAddress'),
        onPress: () => {
          Clipboard.setStringAsync(address).catch((err: unknown) => {
            Logger.error('DAppConnections', 'Failed to copy connected account:', err);
            Alert.alert(t('common.error'), t('dapps.copyFailed'));
          });
        },
      },
    ]);
  };

  return (
    <View style={styles.row}>
      <View style={[styles.tile, { backgroundColor: tileColor }]}>
        <Ionicons name="link" size={18} color="#ffffff" />
      </View>
      <View style={styles.rowText}>
        <View style={styles.headerLine}>
          <PulsingDot active={isActive} />
          <Text style={styles.dappName} numberOfLines={1}>
            {record.name}
          </Text>
        </View>
        <Text style={styles.dappUrl} numberOfLines={1}>
          {hostname(record.url)}
        </Text>
        {record.connectedAccount ? (
          <TouchableOpacity
            activeOpacity={0.6}
            style={styles.accountButton}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel={t('dapps.account')}
            accessibilityHint={t('dapps.accountHint')}
            onPress={revealConnectedAccount}
          >
            <Text style={styles.accountFingerprint} numberOfLines={2}>
              {formatQrlAddressFingerprint(record.connectedAccount)}
            </Text>
          </TouchableOpacity>
        ) : null}
        <Text style={styles.timestamp}>
          {t(WHEN[place], { time: rel })}
          {rel !== abs ? ` · ${abs}` : ''}
        </Text>
      </View>
      <TouchableOpacity
        activeOpacity={0.6}
        style={[styles.actionButton, isActive ? styles.disconnectButton : styles.removeButton]}
        onPress={() => onAction(record.channelId, place)}
      >
        <Text style={[styles.actionText, isActive ? styles.disconnectText : styles.removeText]}>
          {t(ACTION[place])}
        </Text>
      </TouchableOpacity>
    </View>
  );
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  const styles = useStyles();
  const items = React.Children.toArray(children).filter(Boolean);
  if (items.length === 0) return null;
  return (
    <View style={styles.sectionWrap}>
      <Text style={styles.sectionLabel}>{title}</Text>
      {hint ? <Text style={styles.sectionHint}>{hint}</Text> : null}
      <View style={styles.card}>
        {items.map((child, i) => (
          <React.Fragment key={i}>
            {i > 0 ? <View style={styles.divider} /> : null}
            {child}
          </React.Fragment>
        ))}
      </View>
    </View>
  );
}

export default function DAppConnectionsScreen() {
  useNativeLanguage();
  const C = useC();
  const styles = useStyles();
  const navigation = useNavigation();
  const [active, setActive] = useState<DAppConnectionRecord[]>([]);
  const [remembered, setRemembered] = useState<DAppConnectionRecord[]>([]);
  const [recent, setRecent] = useState<DAppConnectionRecord[]>([]);
  const [now, setNow] = useState<number>(() => Date.now());

  useLayoutEffect(() => {
    navigation.setOptions({ headerShown: false });
  }, [navigation]);

  const loadConnections = useCallback(async () => {
    try {
      const [activeRecords, rememberedRecords, recentRecords] = await Promise.all([
        DAppConnectionStore.getActive(),
        DAppConnectionStore.getRemembered(),
        DAppConnectionStore.getRecent(),
      ]);
      setActive(activeRecords);
      setRemembered(rememberedRecords);
      setRecent(recentRecords);
    } catch (err) {
      Logger.error('DAppConnections', 'Failed to load:', err);
      setActive([]);
      setRemembered([]);
      setRecent([]);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      const refresh = () => {
        void loadConnections();
        setNow(Date.now());
      };
      refresh();
      const id = setInterval(refresh, 30_000);
      return () => clearInterval(id);
    }, [loadConnections])
  );

  const endPairing = async (channelId: string) => {
    try {
      const result = await NativeBridge.requestDAppDisconnect(channelId);
      if (!result.success) {
        throw new Error(result.error || 'Disconnect was not confirmed');
      }
      await loadConnections();
    } catch (err) {
      Logger.error('DAppConnections', 'Failed to disconnect:', err);
      Alert.alert(t('common.error'), t('dapps.disconnectFailed'));
    }
  };

  const handleAction = (channelId: string, place: Place) => {
    if (place === 'active') {
      Alert.alert(
        t('dapps.disconnectTitle'),
        t('dapps.disconnectWarning'),
        [
          { text: t('common.cancel'), style: 'cancel' },
          {
            text: t('common.disconnect'),
            style: 'destructive',
            onPress: () => endPairing(channelId),
          },
        ]
      );
    } else if (place === 'remembered') {
      void endPairing(channelId);
    } else {
      DAppConnectionStore.remove(channelId)
        .then(() => loadConnections())
        .catch((err: unknown) => {
          Logger.error('DAppConnections', 'Failed to remove:', err);
          Alert.alert(t('common.error'), t('dapps.removeFailed'));
        });
    }
  };

  const isEmpty = active.length + remembered.length + recent.length === 0;

  return (
    <SafeAreaView style={styles.root} edges={['top', 'left', 'right']}>
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => router.back()}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          style={styles.backButton}
        >
          <Ionicons name="chevron-back" size={28} color={C.textPrimary} />
        </TouchableOpacity>
        <Text style={styles.title}>{t('dapps.title')}</Text>
      </View>

      {isEmpty ? (
        <View style={styles.emptyContainer}>
          <View style={[styles.emptyTile, { backgroundColor: C.card }]}>
            <Ionicons name="link-outline" size={32} color={C.textSecondary} />
          </View>
          <Text style={styles.emptyTitle}>{t('dapps.empty')}</Text>
          <Text style={styles.emptyText}>{t('dapps.pairHint')}</Text>
        </View>
      ) : (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          <Section title={t('dapps.active')}>
            {active.map((r) => (
              <ConnectionRow
                key={r.channelId}
                record={r}
                place="active"
                now={now}
                onAction={handleAction}
              />
            ))}
          </Section>
          <Section title={t('dapps.remembered')} hint={t('dapps.rememberedHint')}>
            {remembered.map((r) => (
              <ConnectionRow
                key={r.channelId}
                record={r}
                place="remembered"
                now={now}
                onAction={handleAction}
              />
            ))}
          </Section>
          <Section title={t('dapps.recent')}>
            {recent.map((r) => (
              <ConnectionRow
                key={r.channelId}
                record={r}
                place="ended"
                now={now}
                onAction={handleAction}
              />
            ))}
          </Section>
          <View style={styles.footer} />
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const useStyles = createThemedStyles((p) => {
  const C = colorsFor(p);
  return {
  root: {
    flex: 1,
    backgroundColor: C.bg,
  },
  header: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 8,
  },
  backButton: {
    width: 36,
    height: 36,
    alignItems: 'flex-start',
    justifyContent: 'center',
    marginLeft: -6,
    marginBottom: 4,
  },
  title: {
    fontSize: 34,
    fontWeight: '700',
    color: C.textPrimary,
    letterSpacing: 0.2,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: 12,
    paddingBottom: 32,
  },
  sectionWrap: {
    paddingHorizontal: 16,
    marginBottom: 24,
  },
  sectionLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: C.textSecondary,
    marginBottom: 10,
    marginLeft: 4,
  },
  sectionHint: {
    fontSize: 13,
    lineHeight: 18,
    color: C.textSecondary,
    marginTop: -4,
    marginBottom: 10,
    marginHorizontal: 4,
  },
  card: {
    backgroundColor: C.card,
    borderRadius: 14,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 14,
    minHeight: 96,
  },
  tile: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 14,
  },
  rowText: {
    flex: 1,
    marginRight: 10,
    justifyContent: 'center',
  },
  headerLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  dappName: {
    fontSize: 16,
    fontWeight: '500',
    color: C.textPrimary,
    flexShrink: 1,
  },
  dappUrl: {
    fontSize: 12,
    color: C.textSecondary,
    marginTop: 2,
  },
  accountFingerprint: {
    color: C.textSecondary,
    fontFamily: 'monospace',
    fontSize: 10,
    lineHeight: 13,
    marginTop: 3,
  },
  accountButton: {
    justifyContent: 'center',
    minHeight: 28,
    paddingVertical: 3,
  },
  timestamp: {
    fontSize: 11,
    color: C.textTertiary,
    marginTop: 3,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: C.divider,
    marginLeft: 60,
  },
  actionButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  disconnectButton: {
    borderColor: `${C.red}55`,
    backgroundColor: `${C.red}14`,
  },
  removeButton: {
    borderColor: `${C.gray}55`,
    backgroundColor: `${C.gray}14`,
  },
  actionText: {
    fontSize: 12,
    fontWeight: '600',
  },
  disconnectText: {
    color: C.red,
  },
  removeText: {
    color: C.textSecondary,
  },
  emptyContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 40,
  },
  emptyTile: {
    width: 64,
    height: 64,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '600',
    color: C.textPrimary,
    marginBottom: 6,
  },
  emptyText: {
    fontSize: 13,
    color: C.textSecondary,
    textAlign: 'center',
    lineHeight: 18,
  },
  footer: {
    height: 24,
  },
  };
});
