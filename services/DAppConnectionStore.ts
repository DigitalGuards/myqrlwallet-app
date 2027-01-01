import AsyncStorage from '@react-native-async-storage/async-storage';
import { isArray, isRecord } from './guards';
import Logger from './Logger';
import { isQrlAddress } from './QrlAddress';

const STORAGE_KEY = '@dapp_connection_history_v3';
const TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_RECORDS = 300;
const MAX_STORAGE_CHARS = 500_000;
const MAX_NAME_LENGTH = 128;
const MAX_URL_LENGTH = 2048;
const CHANNEL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DAppConnectionRecord {
  channelId: string;
  name: string;
  url: string;
  connectedAccount: string;
  connectedAt: number;
  /** When the dApp was last here, or null while it is. */
  awaySince: number | null;
  disconnectedAt: number | null;
  explicitlyDisconnected: boolean;
}

/** One pairing the wallet page holds, and since when its dApp is away. */
export interface DAppPairing {
  channelId: string;
  awaySince: number | null;
}

/**
 * How long a dApp that left still counts as here: a page reload, or the way to
 * this app and back. The wallet page uses the same time, but tells at once when
 * the dApp left: 90 seconds later the page may stand still or be closed.
 */
const REJOIN_GRACE_MS = 90_000;
const isAway = ({ awaySince }: DAppPairing): boolean =>
  awaySince !== null && Date.now() - awaySince >= REJOIN_GRACE_MS;

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The page's list, or null when anything in it is wrong: half a list would end the other half. */
export function parseDAppPairings(value: unknown): DAppPairing[] | null {
  if (!isArray(value) || value.length > MAX_RECORDS) return null;
  const pairings: DAppPairing[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const { channelId, awaySince } = entry;
    if (typeof channelId !== 'string' || !CHANNEL_ID_PATTERN.test(channelId)) return null;
    if (awaySince !== null && !isTime(awaySince)) return null;
    pairings.push({ channelId, awaySince });
  }
  return pairings;
}

class DAppConnectionStore {
  private records: DAppConnectionRecord[] = [];
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  /** What the page said last. A connection that is written later can already be over there. */
  private pairings: readonly DAppPairing[] = [];

  private sanitizeRecord(record: DAppConnectionRecord): DAppConnectionRecord {
    return {
      ...record,
      channelId: record.channelId.slice(0, 36),
      name: record.name.slice(0, MAX_NAME_LENGTH),
      url: record.url.slice(0, MAX_URL_LENGTH),
      connectedAccount: record.connectedAccount,
    };
  }

  private parseStoredRecord(value: unknown): DAppConnectionRecord | null {
    if (!isRecord(value)) return null;
    const {
      channelId,
      name,
      url,
      connectedAccount,
      connectedAt,
      awaySince,
      disconnectedAt,
      explicitlyDisconnected,
    } = value;
    if (
      typeof channelId !== 'string' ||
      !CHANNEL_ID_PATTERN.test(channelId) ||
      typeof name !== 'string' ||
      name.length === 0 ||
      name.length > MAX_NAME_LENGTH ||
      typeof url !== 'string' ||
      url.length > MAX_URL_LENGTH ||
      typeof connectedAccount !== 'string' ||
      !isQrlAddress(connectedAccount) ||
      !isTime(connectedAt) ||
      (disconnectedAt !== null && !isTime(disconnectedAt)) ||
      typeof explicitlyDisconnected !== 'boolean'
    ) {
      return null;
    }
    return {
      channelId,
      name,
      url,
      connectedAccount,
      connectedAt,
      // Records from before the field have none.
      awaySince: isTime(awaySince) ? awaySince : null,
      disconnectedAt,
      explicitlyDisconnected,
    };
  }

  private trimRecords(): void {
    if (this.records.length > MAX_RECORDS) {
      this.records = this.records.slice(0, MAX_RECORDS);
    }
  }

  private async queueWrite(task: () => Promise<void>): Promise<void> {
    const run = this.writeChain
      .catch(() => undefined)
      .then(task)
      .catch((err: unknown) => {
        Logger.error('DAppConnectionStore', 'Write operation failed:', err);
        throw err;
      });
    this.writeChain = run;
    return run;
  }

  /** Load records from AsyncStorage */
  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;

    const load = (async () => {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      if (raw) {
        if (raw.length > MAX_STORAGE_CHARS) {
          Logger.warn('DAppConnectionStore', 'Stored history too large, resetting');
          this.records = [];
          await AsyncStorage.removeItem(STORAGE_KEY);
        } else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            Logger.warn('DAppConnectionStore', 'Stored history is malformed, resetting');
            this.records = [];
            await AsyncStorage.removeItem(STORAGE_KEY);
          }
          if (isArray(parsed)) {
            this.records = parsed.flatMap((r) => {
              const record = this.parseStoredRecord(r);
              return record ? [this.sanitizeRecord(record)] : [];
            });
          } else if (parsed !== undefined) {
            this.records = [];
          }
        }
      }
      this.trimRecords();
      this.loaded = true;
      // Clean up expired on load
      await this.cleanExpired();
    })();
    const inFlight = load.catch((err: unknown) => {
      Logger.error('DAppConnectionStore', 'Failed to load:', err);
      this.records = [];
      this.loaded = false;
      throw err;
    });
    this.loadPromise = inFlight;
    try {
      await inFlight;
    } finally {
      if (this.loadPromise === inFlight) this.loadPromise = null;
    }
  }

  /** Persist records to AsyncStorage */
  private async save(): Promise<void> {
    try {
      const serialized = JSON.stringify(this.records);
      if (serialized.length > MAX_STORAGE_CHARS) {
        throw new Error('dApp connection history exceeds its storage budget');
      }
      await AsyncStorage.setItem(STORAGE_KEY, serialized);
      if ((await AsyncStorage.getItem(STORAGE_KEY)) !== serialized) {
        throw new Error('dApp connection history persistence could not be confirmed');
      }
    } catch (err) {
      Logger.error('DAppConnectionStore', 'Failed to save:', err);
      throw err;
    }
  }

  /** Remove records older than 30 days (from disconnectedAt) */
  private async cleanExpired(): Promise<void> {
    const now = Date.now();
    const before = this.records.length;
    this.records = this.records.filter((r) => {
      if (r.disconnectedAt === null) return true; // still active
      return now - r.disconnectedAt < TTL_MS;
    });
    if (this.records.length !== before) {
      Logger.debug(
        'DAppConnectionStore',
        `Cleaned ${before - this.records.length} expired records`
      );
      await this.save();
    }
  }

  /** Add or update a connection when a dApp connects */
  async onConnected(
    record: Omit<DAppConnectionRecord, 'awaySince' | 'disconnectedAt' | 'explicitlyDisconnected'>
  ): Promise<void> {
    if (!isQrlAddress(record.connectedAccount)) {
      throw new Error('Invalid dApp connected account');
    }
    if (
      !CHANNEL_ID_PATTERN.test(record.channelId) ||
      typeof record.name !== 'string' ||
      record.name.length === 0 ||
      record.name.length > MAX_NAME_LENGTH ||
      typeof record.url !== 'string' ||
      record.url.length > MAX_URL_LENGTH ||
      !isTime(record.connectedAt)
    ) {
      throw new Error('Invalid dApp connection record');
    }
    await this.queueWrite(async () => {
      await this.load();

      const existing = this.records.findIndex((r) => r.channelId === record.channelId);
      const entry = this.sanitizeRecord({
        ...record,
        awaySince:
          this.pairings.find((p) => p.channelId === record.channelId)?.awaySince ?? null,
        disconnectedAt: null,
        explicitlyDisconnected: false,
      });

      if (existing >= 0) {
        this.records[existing] = entry;
      } else {
        this.records.unshift(entry); // newest first
      }
      this.trimRecords();
      await this.save();
    });
  }

  /** Mark a connection as disconnected */
  async onDisconnected(channelId: string, explicit: boolean): Promise<void> {
    if (!CHANNEL_ID_PATTERN.test(channelId)) throw new Error('Invalid dApp channel ID');
    await this.queueWrite(async () => {
      await this.load();

      const record = this.records.find((r) => r.channelId === channelId);
      if (record) {
        record.disconnectedAt = Date.now();
        record.explicitlyDisconnected = record.explicitlyDisconnected || explicit;
        await this.save();
      }
    });
  }

  /**
   * Take over what the wallet page says about its pairings. It is the one that
   * knows: a pairing missing there has ended, also when nobody said so (after
   * its seven days, or while the app was closed), and one that is there lives.
   */
  async onPairings(pairings: readonly DAppPairing[]): Promise<void> {
    await this.queueWrite(async () => {
      await this.load();
      this.pairings = pairings;
      const before = JSON.stringify(this.records);
      const now = Date.now();
      for (const record of this.records) {
        const pairing = pairings.find((p) => p.channelId === record.channelId);
        if (pairing) {
          record.awaySince = pairing.awaySince;
          record.disconnectedAt = null;
          record.explicitlyDisconnected = false;
        } else {
          record.disconnectedAt ??= now;
        }
      }
      if (JSON.stringify(this.records) !== before) await this.save();
    });
  }

  /** Remove a specific connection record */
  async remove(channelId: string): Promise<void> {
    if (!CHANNEL_ID_PATTERN.test(channelId)) throw new Error('Invalid dApp channel ID');
    await this.queueWrite(async () => {
      await this.load();
      this.records = this.records.filter((r) => r.channelId !== channelId);
      await this.save();
    });
  }

  /** Get all records */
  async getAll(): Promise<DAppConnectionRecord[]> {
    await this.load();
    return [...this.records];
  }

  /** Records whose dApp is here */
  async getActive(): Promise<DAppConnectionRecord[]> {
    await this.load();
    return this.records.filter((r) => r.disconnectedAt === null && !isAway(r));
  }

  /** Records whose dApp is away and may come back without a new code, seen last first */
  async getRemembered(): Promise<DAppConnectionRecord[]> {
    await this.load();
    return this.records
      .filter((r) => r.disconnectedAt === null && isAway(r))
      .sort((a, b) => (b.awaySince ?? 0) - (a.awaySince ?? 0));
  }

  /** Get disconnected (past) records */
  async getRecent(): Promise<DAppConnectionRecord[]> {
    await this.load();
    return this.records.filter((r) => r.disconnectedAt !== null);
  }

  /** Count of active connections */
  async activeCount(): Promise<number> {
    await this.load();
    return this.records.filter((r) => r.disconnectedAt === null).length;
  }

  /** Clear all records */
  async clear(): Promise<void> {
    await this.queueWrite(async () => {
      try {
        await this.load();
      } catch {
        this.records = [];
        this.loaded = true;
      }
      this.records = [];
      this.pairings = [];
      await this.save();
      await AsyncStorage.removeItem('@dapp_connection_history');
      if ((await AsyncStorage.getItem('@dapp_connection_history')) !== null) {
        throw new Error('Legacy dApp history removal could not be confirmed');
      }
    });
  }
}

export default new DAppConnectionStore();
