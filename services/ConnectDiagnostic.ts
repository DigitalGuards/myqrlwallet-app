/**
 * The wallet page reports what the dApp connection does as a fixed vocabulary.
 * Everything here is an exact-match check against lists. A message with any
 * other event, code, tag, number or extra field is rejected, so the page has
 * no way to put free text into the diagnostics.
 */
export const CONNECT_DIAGNOSTIC_EVENTS = [
  'socket_up',
  'socket_down',
  'join_ok',
  'join_refused',
  'rejoin_abandoned',
  'request_in',
  'request_out',
  'send_ack_timeout',
  'fail_closed',
  'decrypt_failure',
  'terminate_sent',
  'terminate_received',
  'session_removed',
  'redelivery_list',
  'dapp_left',
  'dapp_back',
] as const;

export type ConnectDiagnosticEvent = (typeof CONNECT_DIAGNOSTIC_EVENTS)[number];

/** The codes each event may carry. An event that is not listed carries none. */
export const CONNECT_DIAGNOSTIC_CODES: Readonly<Partial<Record<ConnectDiagnosticEvent, readonly string[]>>> = {
  join_refused: ['wallet_already_connected', 'other'],
  request_in: ['accounts', 'transaction', 'sign', 'chain', 'other'],
  request_out: ['approved', 'declined', 'error'],
  fail_closed: [
    'send_outcome_unknown',
    'chain_id_unavailable',
    'checkpoint_failed',
    'origin_invalid',
    'origin_changed',
    'status_persist_failed',
    'encrypt_failed',
  ],
  session_removed: ['user', 'dapp', 'stale', 'desync', 'fail_closed', 'epoch'],
};

export interface ConnectDiagnosticLine {
  event: ConnectDiagnosticEvent;
  tag?: string;
  n?: number;
  code?: string;
}

// documentId is the bridge's own envelope field, checked before this runs.
const ALLOWED_KEYS: ReadonlySet<string> = new Set(['documentId', 'event', 'tag', 'n', 'code']);
const TAG_PATTERN = /^[0-9a-f]{4}$/;

function has(payload: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(payload, key);
}

/** The validated parts of a CONNECT_DIAGNOSTIC payload, or null when anything is off the lists. */
export function parseConnectDiagnostic(payload: Record<string, unknown> | undefined): ConnectDiagnosticLine | null {
  if (!payload) return null;
  for (const key of Object.keys(payload)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }
  const event = CONNECT_DIAGNOSTIC_EVENTS.find((candidate) => candidate === payload.event);
  if (!event) return null;
  const line: ConnectDiagnosticLine = { event };

  if (has(payload, 'tag')) {
    const { tag } = payload;
    if (typeof tag !== 'string' || !TAG_PATTERN.test(tag)) return null;
    line.tag = tag;
  }
  if (has(payload, 'n')) {
    const { n } = payload;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 9999) return null;
    line.n = n;
  }
  if (has(payload, 'code')) {
    const allowed = CONNECT_DIAGNOSTIC_CODES[event];
    const code = allowed?.find((candidate) => candidate === payload.code);
    if (!code) return null;
    line.code = code;
  }
  return line;
}

/**
 * The longest line formatConnectDiagnostic can produce: the longest event with
 * a tag, the largest n and the longest code that event allows. It bounds the
 * size of the connect ring by construction.
 */
export const CONNECT_DIAGNOSTIC_MAX_LINE_CHARS: number = Math.max(
  ...CONNECT_DIAGNOSTIC_EVENTS.flatMap((event) =>
    (CONNECT_DIAGNOSTIC_CODES[event] ?? [undefined]).map(
      (code) => formatConnectDiagnostic({ event, tag: 'ffff', n: 9999, ...(code ? { code } : {}) }).length,
    ),
  ),
);

/** The one line the app writes, built only from validated parts. */
export function formatConnectDiagnostic(line: ConnectDiagnosticLine): string {
  const parts = [`DAppConnect ${line.event}`];
  if (line.tag !== undefined) parts.push(`tag=${line.tag}`);
  if (line.n !== undefined) parts.push(`n=${line.n}`);
  if (line.code !== undefined) parts.push(`code=${line.code}`);
  return parts.join(' ');
}
