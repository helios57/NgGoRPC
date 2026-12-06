import { computed, signal } from '@angular/core';
import { Subject, Subscription } from 'rxjs';
import { AuthenticationError, NgGoRpcClient, WebSocketRpcTransport } from 'nggorpc';
import { GreeterDefinition, HelloRequest } from './generated/greeter';

/**
 * The demo's labs for the 2.0 streaming and authentication features. Each one
 * is driven by buttons in app.html with stable ids, which the e2e suite clicks
 * (e2e-tests/tests/incremental-streams.spec.ts, ticket-auth.spec.ts and
 * z-resilient-stream.spec.ts). All state the view shows is a signal.
 */

type LabStatus = 'idle' | 'open' | 'complete' | 'cancelled' | 'error';

/**
 * Client streaming with an Observable: each "Send" is one emission of a Subject
 * (one DATA frame), "Complete" completes it (a bare EOS), and the server answers
 * with one aggregated greeting.
 */
export class ClientStreamLab {
  readonly status = signal<LabStatus>('idle');
  readonly sent = signal(0);
  readonly result = signal('-');
  private requests?: Subject<HelloRequest>;
  private sub?: Subscription;

  constructor(private readonly transport: WebSocketRpcTransport) {}

  start(): void {
    this.cancel();
    const requests = new Subject<HelloRequest>();
    this.requests = requests;
    this.sent.set(0);
    this.result.set('-');
    this.status.set('open');
    this.sub = this.transport
      .clientStream(GreeterDefinition, GreeterDefinition.methods.sayHelloClientStream, requests.asObservable())
      .subscribe({
        next: (response) => this.result.set(response.message),
        error: (err: Error) => {
          this.result.set(`error: ${err.message}`);
          this.status.set('error');
        },
        complete: () => this.status.set('complete'),
      });
  }

  send(name: string): void {
    if (this.status() !== 'open' || !this.requests) {
      return;
    }
    this.requests.next({ name });
    this.sent.update((n) => n + 1);
  }

  /** Half-close: the server's Recv() returns io.EOF and it answers. */
  complete(): void {
    this.requests?.complete();
  }

  cancel(): void {
    if (this.status() === 'open') {
      this.status.set('cancelled');
    }
    this.sub?.unsubscribe();
    this.sub = undefined;
    this.requests = undefined;
  }
}

/**
 * Bidirectional streaming with an Observable: the server answers each request
 * as it arrives, so request and response interleave; "Complete" half-closes,
 * "Cancel" unsubscribes (RST_STREAM CANCEL).
 */
export class BidiLab {
  readonly status = signal<LabStatus>('idle');
  readonly sent = signal(0);
  readonly responses = signal<string[]>([]);
  readonly error = signal('-');
  private requests?: Subject<HelloRequest>;
  private sub?: Subscription;

  constructor(private readonly transport: WebSocketRpcTransport) {}

  start(): void {
    this.cancel();
    const requests = new Subject<HelloRequest>();
    this.requests = requests;
    this.sent.set(0);
    this.responses.set([]);
    this.error.set('-');
    this.status.set('open');
    this.sub = this.transport
      .bidiStream(GreeterDefinition, GreeterDefinition.methods.sayHelloBidirectional, requests.asObservable())
      .subscribe({
        next: (response) => this.responses.update((list) => [...list, response.message]),
        error: (err: Error) => {
          this.error.set(err.message);
          this.status.set('error');
        },
        complete: () => this.status.set('complete'),
      });
  }

  send(name: string): void {
    if (this.status() !== 'open' || !this.requests) {
      return;
    }
    this.requests.next({ name });
    this.sent.update((n) => n + 1);
  }

  complete(): void {
    this.requests?.complete();
  }

  cancel(): void {
    if (this.status() === 'open') {
      this.status.set('cancelled');
    }
    this.sub?.unsubscribe();
    this.sub = undefined;
    this.requests = undefined;
  }
}

/**
 * resilientStream() over the example server's resumable SayHelloStream: the
 * request is the last sequence number seen, so after a reconnect the stream
 * continues where it left off. Every request the factory builds is listed as
 * `<attempt>:<lastSeen>`, and every message that does not continue the
 * sequence by exactly one is counted as a duplicate or a gap.
 */
export class ResumeLab {
  readonly active = signal(false);
  readonly lastSeq = signal(0);
  readonly received = signal(0);
  readonly duplicates = signal(0);
  readonly gaps = signal(0);
  readonly requests = signal<string[]>([]);
  readonly error = signal('-');
  private sub?: Subscription;

  constructor(private readonly transport: WebSocketRpcTransport) {}

  start(): void {
    this.stop();
    this.lastSeq.set(0);
    this.received.set(0);
    this.duplicates.set(0);
    this.gaps.set(0);
    this.requests.set([]);
    this.error.set('-');
    this.active.set(true);
    this.sub = this.transport
      .resilientStream(GreeterDefinition, GreeterDefinition.methods.sayHelloStream, ({ attempt }) => {
        const lastSeen = this.lastSeq();
        this.requests.update((list) => [...list, `${attempt}:${lastSeen}`]);
        return { name: String(lastSeen) };
      })
      .subscribe({
        next: (response) => {
          const seq = Number(response.message.replace(/^seq:/, ''));
          const last = this.lastSeq();
          if (seq <= last) {
            this.duplicates.update((n) => n + 1);
            return;
          }
          if (seq !== last + 1) {
            this.gaps.update((n) => n + 1);
          }
          this.lastSeq.set(seq);
          this.received.update((n) => n + 1);
        },
        error: (err: Error) => {
          this.error.set(err.message);
          this.active.set(false);
        },
        complete: () => this.active.set(false),
      });
  }

  stop(): void {
    this.sub?.unsubscribe();
    this.sub = undefined;
    this.active.set(false);
  }
}

/**
 * The ticket handshake against the example server's /ws-secure endpoint: the
 * `subprotocols` callback fetches a single-use ticket from POST /api/ws-ticket
 * on every attempt. "Login" stands in for a real login (the example server
 * fakes the session with an X-Demo-Session header); without it the ticket
 * endpoint answers 401, which the callback turns into an AuthenticationError.
 * "Logout" revokes the session on the server, which closes its sockets with
 * 1008. Both end in AuthFailed, which nothing leaves except connect().
 */
export class TicketLab {
  private readonly client = signal<NgGoRpcClient | undefined>(undefined);
  readonly session = signal<string | null>(null);
  readonly status = computed<string>(() => this.client()?.connectionState() ?? 'idle');
  readonly lastError = computed(() => {
    const error = this.client()?.lastError();
    return error ? `${error.kind} ${error.code ?? '-'}` : '-';
  });
  readonly ticketRequests = signal(0);
  readonly authFailures = signal(0);
  readonly rpcResult = signal('-');
  readonly logoutResult = signal('-');
  private sessionSeq = 0;
  private rpcSub?: Subscription;

  login(): void {
    this.sessionSeq++;
    this.session.set(`demo-session-${Date.now()}-${this.sessionSeq}`);
  }

  async logout(): Promise<void> {
    const session = this.session();
    this.session.set(null);
    if (!session) {
      return;
    }
    const res = await fetch('/api/logout', { method: 'POST', headers: { 'X-Demo-Session': session } });
    const body = (await res.json()) as { closed: number };
    this.logoutResult.set(`closed ${body.closed}`);
  }

  /** Connects, or — from AuthFailed or any other state — starts over. */
  connect(): void {
    let client = this.client();
    if (!client) {
      client = new NgGoRpcClient({
        baseReconnectDelay: 500,
        maxReconnectDelay: 1000,
        enableLogging: true,
        subprotocols: () => this.offer(),
        onAuthFailure: () => this.authFailures.update((n) => n + 1),
      });
      this.client.set(client);
    }
    client.connect(secureUrl(), true);
  }

  sayHello(): void {
    const client = this.client();
    if (!client) {
      return;
    }
    this.rpcSub?.unsubscribe();
    this.rpcResult.set('...');
    this.rpcSub = new WebSocketRpcTransport(client)
      .request(GreeterDefinition, GreeterDefinition.methods.sayHello, { name: 'Ticket' })
      .subscribe({
        next: (response) => this.rpcResult.set(response.message),
        error: (err: Error) => this.rpcResult.set(`error: ${err.message}`),
      });
  }

  destroy(): void {
    this.rpcSub?.unsubscribe();
    this.client()?.disconnect();
  }

  /** The subprotocols callback: one ticket per connection attempt. */
  private async offer(): Promise<string[]> {
    this.ticketRequests.update((n) => n + 1);
    const session = this.session();
    const res = await fetch('/api/ws-ticket', {
      method: 'POST',
      headers: session ? { 'X-Demo-Session': session } : {},
    });
    if (res.status === 401) {
      throw new AuthenticationError();
    }
    if (!res.ok) {
      throw new Error('ticket endpoint unavailable'); // retried with backoff
    }
    const { ticket } = (await res.json()) as { ticket: string };
    return ['nggorpc.v1', `nggorpc.ticket.${ticket}`];
  }
}

function secureUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws-secure`;
}
