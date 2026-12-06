import { ChangeDetectionStrategy, Component, DestroyRef, Injector, Signal, computed, inject, signal } from '@angular/core';
import { FormField, form } from '@angular/forms/signals';
import { Observable, Subscription } from 'rxjs';
import { ConnectionState, NgGoRpcClient, WebSocketRpcTransport, debugInterceptor } from 'nggorpc';
import { injectConnection } from 'nggorpc/signals';
import { GreeterDefinition, HelloResponse, Tick } from './generated/greeter';
import { BidiLab, ClientStreamLab, ResumeLab, TicketLab } from './labs';

/**
 * E2E test hooks. The Playwright specs reach into the running app through these two globals
 * (see e2e-tests/tests/large-metadata.spec.ts and resource-exhaustion.spec.ts) — they are part of
 * the demo's contract with the test suite, not leftover debug code. Declaring them here keeps the
 * assignment below type-checked instead of casting `window` to `any`.
 */
declare global {
  interface Window {
    GreeterDefinition: typeof GreeterDefinition;
    appComponent: App;
  }
}

type SpMode = 'match' | 'unknown' | 'mismatch' | 'none';

/**
 * One user-startable server stream: its subscription and an `active` signal the
 * template can read. Zoneless change detection only sees signal writes, so the
 * "is it running" state must be a signal, not a getter over the subscription.
 */
class StreamSlot<T> {
  readonly active = signal(false);
  private sub?: Subscription;

  start(source: Observable<T>, onValue: (value: T) => void, label: string): void {
    if (this.sub) {
      return; // already running
    }
    this.active.set(true);
    this.sub = source.subscribe({
      next: onValue,
      error: (err: Error) => {
        console.error(`${label} error:`, err);
        this.reset();
      },
      complete: () => {
        console.log(`${label} completed`);
        this.reset();
      },
    });
  }

  stop(): void {
    this.sub?.unsubscribe();
    this.reset();
  }

  private reset(): void {
    this.sub = undefined;
    this.active.set(false);
  }
}

function wsUrl(): string {
  // Same host/port as the page: nginx proxies /ws to the backend.
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

const STATUS_LABELS: Record<ConnectionState, string> = {
  [ConnectionState.Connecting]: 'Connecting',
  [ConnectionState.Connected]: 'Connected',
  [ConnectionState.Reconnecting]: 'Reconnecting',
  [ConnectionState.Disconnected]: 'Disconnected',
  [ConnectionState.AuthFailed]: 'Authentication failed',
};

@Component({
  selector: 'app-root',
  imports: [FormField],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  private readonly injector = inject(Injector);

  readonly title = 'NgGoRPC Infinite Ticker Demo';

  private readonly rpcClient = new NgGoRpcClient({
    pingInterval: 30000,
    baseReconnectDelay: 2000,
    maxReconnectDelay: 30000,
    enableLogging: true,
    // Used only when the server advertises an endpoint and the browser can
    // reach it; otherwise this stays a WebSocket connection.
    webTransport: true,
    // Logs each call's path, kind, status, duration and sizes in development
    // builds; a pass-through in production builds.
    interceptors: [debugInterceptor()],
  });

  /** The connection as signals (nggorpc/signals): state, derived flags, transport. */
  private readonly connection = injectConnection(this.rpcClient);

  /** Which transport the main connection runs on. */
  readonly transportKind = this.connection.transport;
  private readonly transport = new WebSocketRpcTransport(this.rpcClient);

  /** The client's own state signal — no polling. Its values double as CSS classes. */
  readonly status = this.connection.state;

  /** What the status bar says for each state. */
  readonly statusLabel = computed(() => STATUS_LABELS[this.status()]);

  readonly connected = this.connection.isConnected;
  readonly reconnecting = computed(() => this.status() === ConnectionState.Reconnecting);

  /** The reconnect attempt in progress, shown while reconnecting. */
  readonly reconnectAttempt = this.connection.reconnectAttempt;

  /** Whether the main connection is in AuthFailed (derived by nggorpc/signals). */
  readonly authFailed = this.connection.isAuthFailed;

  // Streaming lab: incremental client streaming, bidi, and a resumable resilientStream
  readonly clientStreamLab = new ClientStreamLab(this.transport);
  readonly bidiLab = new BidiLab(this.transport);
  readonly resumeLab = new ResumeLab(this.transport);
  readonly labName = form(signal({ name: 'Ada' }));

  // Ticket lab: a separate client on /ws-secure
  readonly ticketLab = new TicketLab();

  // Unary RPC (Signal Forms model)
  readonly greeting = form(signal({ name: 'World' }));
  readonly greetingResponse = signal('');
  readonly greetingError = signal('');

  // Server streaming
  readonly ticker = new StreamSlot<Tick>();
  readonly tickCount = signal(0);
  readonly lastTimestamp = signal('-');

  // Concurrent streams
  readonly stream1 = new StreamSlot<Tick>();
  readonly stream2 = new StreamSlot<Tick>();
  readonly stream1Count = signal(0);
  readonly stream2Count = signal(0);

  // requestSignal examples
  readonly signalGreeting = form(signal({ name: 'Signal World' }));
  private readonly signalGreetingSource = signal<Signal<HelloResponse | undefined> | undefined>(undefined);
  /** Flattens "the signal of the latest call" into the response itself. */
  readonly signalGreetingResponse = computed(() => this.signalGreetingSource()?.());
  readonly signalStream = new StreamSlot<Tick>();
  readonly signalStreamTick = signal<Tick | undefined>(undefined);

  /**
   * Subprotocol lab.
   *
   * A SECOND client, deliberately separate from the one above: it does not
   * connect on load, and nothing else in this demo shares it. The e2e suite
   * (e2e-tests/tests/subprotocol.spec.ts) drives it to exercise the three
   * outcomes of a WebSocket subprotocol handshake against the real Go server —
   * the pair being selected, the server selecting nothing, and no offer at all —
   * none of which a unit test with a mock socket can honestly cover.
   */
  private readonly spClient = signal<NgGoRpcClient | undefined>(undefined);
  readonly spStatus = computed<string>(() => this.spClient()?.connectionState() ?? 'idle');
  /**
   * What the server selected: a value, `(none)` for '', `(not connected)` for null.
   * Keyed on the state signal: the client swaps its socket before every state
   * change, so the selection can only change when the state does.
   */
  readonly spNegotiated = computed(() => {
    const client = this.spClient();
    if (!client || client.connectionState() !== ConnectionState.Connected) {
      return '(not connected)';
    }
    const negotiated = client.negotiatedSubprotocol();
    return negotiated === null ? '(not connected)' : negotiated === '' ? '(none)' : negotiated;
  });
  /** The offer the callback produced most recently, joined for display. */
  readonly spLastOffer = signal('-');
  /** How many times the callback has been evaluated on this page. */
  readonly spOfferCount = signal(0);
  /** The result of the one RPC each lab connection issues, or its error. */
  readonly spRpcResult = signal('-');
  private spMode: SpMode = 'none';
  private spSeq = 0;
  private spRpcSubscription?: Subscription;

  constructor() {
    this.rpcClient.connect(wsUrl(), true);

    window.GreeterDefinition = GreeterDefinition;
    window.appComponent = this;

    inject(DestroyRef).onDestroy(() => {
      this.spDisconnect();
      this.ticker.stop();
      this.stream1.stop();
      this.stream2.stop();
      this.signalStream.stop();
      this.clientStreamLab.cancel();
      this.bidiLab.cancel();
      this.resumeLab.stop();
      this.ticketLab.destroy();
      this.rpcClient.disconnect();
    });
  }

  /** Used by the E2E specs to issue arbitrary calls on the main connection. */
  createTransport(): WebSocketRpcTransport {
    return new WebSocketRpcTransport(this.rpcClient);
  }

  sayHello(): void {
    this.greetingError.set('');
    this.greetingResponse.set('Loading...');
    this.transport
      .request(GreeterDefinition, GreeterDefinition.methods.sayHello, { name: this.greeting.name().value() })
      .subscribe({
        next: (response: HelloResponse) => {
          this.greetingResponse.set(response.message);
          console.log('SayHello response:', truncateForLog(response.message));
        },
        error: (err: Error) => {
          this.greetingError.set(err.message);
          this.greetingResponse.set('');
          console.error('SayHello error:', truncateForLog(err.message));
        },
      });
  }

  startTicker(): void {
    if (this.ticker.active()) {
      return;
    }
    this.tickCount.set(0);
    this.lastTimestamp.set('-');
    this.ticker.start(this.tick$(), (tick) => {
      this.tickCount.set(Number(tick.count));
      this.lastTimestamp.set(new Date(Number(tick.timestamp) * 1000).toLocaleString());
    }, 'Ticker');
  }

  startStream1(): void {
    if (!this.stream1.active()) {
      this.stream1Count.set(0);
      this.stream1.start(this.tick$(), (tick) => this.stream1Count.set(Number(tick.count)), 'Stream 1');
    }
  }

  startStream2(): void {
    if (!this.stream2.active()) {
      this.stream2Count.set(0);
      this.stream2.start(this.tick$(), (tick) => this.stream2Count.set(Number(tick.count)), 'Stream 2');
    }
  }

  /**
   * requestSignal() wraps toSignal(), which needs an injection context. A click
   * handler is not one, so the component's injector is passed explicitly; the
   * signal's subscription then lives as long as this component.
   */
  sayHelloWithSignal(): void {
    this.signalGreetingSource.set(
      this.transport.requestSignal(
        GreeterDefinition,
        GreeterDefinition.methods.sayHello,
        { name: this.signalGreeting.name().value() },
        { injector: this.injector },
      ),
    );
  }

  startSignalStream(): void {
    if (!this.signalStream.active()) {
      this.signalStreamTick.set(undefined);
      this.signalStream.start(this.tick$(), (tick) => this.signalStreamTick.set(tick), 'Signal Stream');
    }
  }

  /**
   * Opens a lab connection in one of the modes.
   *
   * The RPC is issued SYNCHRONOUSLY after connect(), while the socket is still
   * CONNECTING, so it is always queued rather than sent. That is deliberate: it
   * makes the RPC outcome a readout of the CONNECTION outcome. On the match path
   * it must be flushed and answered; on the mismatch path, where no socket ever
   * opens, it must still be sitting in the queue — which is exactly what a
   * caller sees when it offers something the server will not select.
   */
  spConnect(mode: SpMode): void {
    this.spDisconnect();
    this.spMode = mode;
    this.spRpcResult.set('-');

    const client = new NgGoRpcClient({
      // Short delays so a retry storm would be visible within a test's patience
      // rather than hidden behind a 30s backoff.
      baseReconnectDelay: 500,
      maxReconnectDelay: 1000,
      enableLogging: true,
      subprotocols: () => this.spNextOffer(),
    });
    this.spClient.set(client);
    client.connect(wsUrl(), true);

    this.spRpcSubscription = new WebSocketRpcTransport(client)
      .request(GreeterDefinition, GreeterDefinition.methods.sayHello, { name: 'Subprotocol' })
      .subscribe({
        next: (response: HelloResponse) => this.spRpcResult.set(response.message),
        error: (err: Error) => this.spRpcResult.set(`error: ${err.message}`),
      });
  }

  /** Graceful reconnect — the path that re-evaluates the subprotocol callback. */
  spReconnect(): void {
    this.spClient()?.reconnect();
  }

  spDisconnect(): void {
    this.spRpcSubscription?.unsubscribe();
    this.spRpcSubscription = undefined;
    this.spClient()?.disconnect();
    this.spClient.set(undefined);
  }

  private tick$(): Observable<Tick> {
    return this.transport.request(GreeterDefinition, GreeterDefinition.methods.infiniteTicker);
  }

  /**
   * The subprotocol callback itself. It mints a NEW id on every evaluation, so a
   * reconnect that reuses the first offer is visible as a repeated id both here
   * and in the server's audit — which is the property the whole
   * function-not-array design exists for.
   */
  private spNextOffer(): string[] | null {
    if (this.spMode === 'none') {
      return null;
    }
    this.spSeq++;
    // `demo.sid.s<n>` is in the server's session table; `demo.sid.u<n>` is the
    // same SHAPE and is not. The difference is a lookup on the server, not a
    // pattern, which is what makes "connected and negotiated" and "credential
    // valid" two separable outcomes instead of one.
    const version = this.spMode === 'mismatch' ? 'demo.vX-unsupported' : 'demo.v1';
    const prefix = this.spMode === 'unknown' ? 'u' : 's';
    const offer = [version, `demo.sid.${prefix}${this.spSeq}`];
    this.spOfferCount.set(this.spSeq);
    this.spLastOffer.set(offer.join(' '));
    return offer;
  }
}

/** Truncates long strings for logging: the first 20 chars plus the total size. */
function truncateForLog(s: string): string {
  return s.length <= 20 ? s : `${s.substring(0, 20)}... (size: ${s.length})`;
}
