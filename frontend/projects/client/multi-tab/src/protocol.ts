import {CloseInfo, ConnectionError, ConnectionState, GrpcError, GrpcStatus, RpcCallKind, TransportKind, WebTransportFallback} from 'nggorpc';

/**
 * The messages tabs exchange over the BroadcastChannel. Every message carries
 * the protocol version and the sender's tab id; messages for one tab carry its
 * id in `to`, and every other tab ignores them.
 *
 * Nothing here carries a credential of the client itself: no auth token, no
 * subprotocol offer, no negotiated subprotocol. Call metadata is forwarded as
 * the caller (and its interceptors) set it.
 */
export const PROTOCOL_VERSION = 1;

interface Envelope {
    v: typeof PROTOCOL_VERSION;
    from: string;
}

/** A follower asks the leader to announce itself. */
export interface HelloMessage extends Envelope { t: 'hello' }

/** The leader's connection; doubles as its announcement. */
export interface StateMessage extends Envelope {
    t: 'state';
    /** When this tab became leader: a newer leader wins over a stale message. */
    since: number;
    state: ConnectionState;
    reconnectAttempt: number;
    lastError: ConnectionError | null;
    transport: TransportKind | null;
}

/** The leader gives up leadership (disconnect or destroy). */
export interface ByeMessage extends Envelope { t: 'bye' }

export interface AuthMessage extends Envelope { t: 'auth'; error: ConnectionError }
export interface CloseMessage extends Envelope { t: 'close'; info: CloseInfo }
export interface FallbackMessage extends Envelope { t: 'fallback'; fallback: WebTransportFallback }

/** A follower asks the leader to `reconnect()`. */
export interface ReconnectMessage extends Envelope { t: 'reconnect'; to: string }

/** A follower starts a call on the leader. */
export interface CallMessage extends Envelope {
    t: 'call';
    to: string;
    id: number;
    service: string;
    method: string;
    metadata: Record<string, string>;
    kind: RpcCallKind;
    attempt: number;
    /** The request messages emitted before the call was sent. */
    initial: Uint8Array[];
    /** The requests had already completed: `initial` is all of them. */
    ended: boolean;
}

/** Follower → leader, per call: one more request, half-close, or cancel. */
export interface DataMessage extends Envelope { t: 'data'; to: string; id: number; payload: Uint8Array }
export interface EndMessage extends Envelope { t: 'end'; to: string; id: number }
export interface CancelMessage extends Envelope { t: 'cancel'; to: string; id: number }

/** Leader → follower, per call: a response, the end, or a failure. */
export interface NextMessage extends Envelope { t: 'next'; to: string; id: number; payload: Uint8Array }
export interface CompleteMessage extends Envelope { t: 'complete'; to: string; id: number }
export interface ErrorMessage extends Envelope { t: 'error'; to: string; id: number; code: GrpcStatus; message: string }

export type TabMessage =
    | HelloMessage
    | StateMessage
    | ByeMessage
    | AuthMessage
    | CloseMessage
    | FallbackMessage
    | ReconnectMessage
    | CallMessage
    | DataMessage
    | EndMessage
    | CancelMessage
    | NextMessage
    | CompleteMessage
    | ErrorMessage;

/** Distributes `Omit` over the union, so a message can be built without its envelope. */
export type Unenveloped<M> = M extends TabMessage ? Omit<M, 'v' | 'from'> : never;

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;
const isString = (value: unknown): value is string => typeof value === 'string';
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array;
const oneOf = (values: readonly unknown[]) => (value: unknown) => values.includes(value);

const isState = oneOf(Object.values(ConnectionState));
const isTransport = oneOf(['websocket', 'webtransport', null]);
const isKind = oneOf(['unary', 'server_streaming', 'client_streaming', 'bidi_streaming']);
const isStatus = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 16;

function isConnectionError(value: unknown): value is ConnectionError {
    return isObject(value)
        && oneOf(['closed', 'auth', 'subprotocols', 'negotiation'])(value['kind'])
        && (value['code'] === null || isNumber(value['code']))
        && isString(value['reason'])
        && (value['status'] === undefined || isStatus(value['status']))
        && isNumber(value['timestamp']);
}

function isMetadata(value: unknown): value is Record<string, string> {
    return isObject(value) && !Array.isArray(value) && Object.values(value).every(isString);
}

/** A per-call message: addressed to one tab, with the call's id. */
const isCallAddressed = (m: Fields) => isString(m['to']) && isId(m['id']);

/** What each message kind must carry beyond the envelope. */
const validators: Record<TabMessage['t'], (m: Fields) => boolean> = {
    hello: () => true,
    bye: () => true,
    state: (m) => isNumber(m['since']) && isState(m['state']) && isNumber(m['reconnectAttempt'])
        && (m['lastError'] === null || isConnectionError(m['lastError'])) && isTransport(m['transport']),
    auth: (m) => isConnectionError(m['error']),
    close: (m) => isObject(m['info']) && isNumber(m['info']['code']) && isString(m['info']['reason'])
        && typeof m['info']['wasClean'] === 'boolean',
    fallback: (m) => isObject(m['fallback']) && isString(m['fallback']['url']) && isNumber(m['fallback']['code']),
    reconnect: (m) => isString(m['to']),
    call: (m) => isCallAddressed(m) && isString(m['service']) && isString(m['method']) && isMetadata(m['metadata'])
        && isKind(m['kind']) && isId(m['attempt']) && Array.isArray(m['initial']) && m['initial'].every(isBytes)
        && typeof m['ended'] === 'boolean',
    data: (m) => isCallAddressed(m) && isBytes(m['payload']),
    end: isCallAddressed,
    cancel: isCallAddressed,
    next: (m) => isCallAddressed(m) && isBytes(m['payload']),
    complete: isCallAddressed,
    error: (m) => isCallAddressed(m) && isStatus(m['code']) && isString(m['message']),
};

/**
 * A well-formed message of this protocol version from another tab. Every
 * field the receiver reads is checked for its kind, so a malformed message
 * (another version, another app on the same channel name, a bug) is ignored
 * instead of throwing in `onmessage` or reaching the connection.
 */
export function isTabMessage(data: unknown): data is TabMessage {
    if (!isObject(data) || data['v'] !== PROTOCOL_VERSION || !isString(data['from']) || !isString(data['t'])) {
        return false;
    }
    const validate = Object.prototype.hasOwnProperty.call(validators, data['t']) ? validators[data['t'] as TabMessage['t']] : null;
    return validate !== null && validate(data);
}

/**
 * A call's failure as sent to the tab that made it: the status and message of
 * a `GrpcError`; anything else (which the client does not produce) as UNKNOWN
 * without its message.
 */
export function toWireError(err: unknown): { code: GrpcStatus; message: string } {
    return err instanceof GrpcError
        ? {code: err.code, message: err.message}
        : {code: GrpcStatus.UNKNOWN, message: 'The call failed in the leader tab'};
}
