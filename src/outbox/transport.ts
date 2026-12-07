export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface WebhookResponse {
  status: number;
}

export interface WebhookTransport {
  send(req: WebhookRequest): Promise<WebhookResponse>;
}

export class HttpTransport implements WebhookTransport {
  constructor(private readonly timeoutMs = 10_000) {}

  async send(req: WebhookRequest): Promise<WebhookResponse> {
    const res = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'manual',
    });
    // Drain the body so the socket can be reused.
    await res.arrayBuffer().catch(() => undefined);
    return { status: res.status };
  }
}

/** Offline transport: records requests instead of sending them. Used for demos and tests. */
export class MockTransport implements WebhookTransport {
  readonly sent: WebhookRequest[] = [];

  constructor(private readonly respond: (req: WebhookRequest) => number = () => 200) {}

  async send(req: WebhookRequest): Promise<WebhookResponse> {
    this.sent.push(req);
    return { status: this.respond(req) };
  }
}
