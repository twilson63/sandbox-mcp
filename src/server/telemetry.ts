export type LogLevel = 'info' | 'warn' | 'error';

export type LogEvent = {
  level: LogLevel;
  event: string;
  requestId?: string;
  transport?: 'rest' | 'mcp' | 'management';
  route?: string;
  tool?: string;
  tenantId?: string;
  sandboxName?: string;
  statusCode?: number;
  durationMs?: number;
  outcome?: 'success' | 'error' | 'forbidden' | 'unauthorized' | 'rate_limited' | 'expired';
  error?: string;
  [key: string]: unknown;
};

export type MetricsSnapshot = {
  rest: {
    requests: number;
    errors: number;
    authFailures: number;
  };
  management: {
    requests: number;
    mutations: number;
    authFailures: number;
  };
  mcp: {
    sessionsStarted: number;
    sessionsClosed: number;
    toolCalls: number;
    toolErrors: number;
    authFailures: number;
  };
  signup: {
    attempts: number;
    succeeded: number;
    failed: number;
  };
};

export class InMemoryTelemetry {
  private readonly snapshot: MetricsSnapshot = {
    rest: { requests: 0, errors: 0, authFailures: 0 },
    management: { requests: 0, mutations: 0, authFailures: 0 },
    mcp: { sessionsStarted: 0, sessionsClosed: 0, toolCalls: 0, toolErrors: 0, authFailures: 0 },
    signup: { attempts: 0, succeeded: 0, failed: 0 },
  };

  recordRestRequest(statusCode: number) {
    this.snapshot.rest.requests += 1;
    if (statusCode >= 400) this.snapshot.rest.errors += 1;
  }

  recordRestAuthFailure() {
    this.snapshot.rest.authFailures += 1;
  }

  recordManagementRequest(statusCode: number, mutation = false) {
    this.snapshot.management.requests += 1;
    if (mutation) this.snapshot.management.mutations += 1;
  }

  recordManagementAuthFailure() {
    this.snapshot.management.authFailures += 1;
  }

  recordMcpSessionStarted() {
    this.snapshot.mcp.sessionsStarted += 1;
  }

  recordMcpSessionClosed() {
    this.snapshot.mcp.sessionsClosed += 1;
  }

  recordMcpToolCall(isError: boolean) {
    this.snapshot.mcp.toolCalls += 1;
    if (isError) this.snapshot.mcp.toolErrors += 1;
  }

  recordMcpAuthFailure() {
    this.snapshot.mcp.authFailures += 1;
  }

  recordSignupAttempt() {
    this.snapshot.signup.attempts += 1;
  }

  recordSignupResult(succeeded: boolean) {
    if (succeeded) this.snapshot.signup.succeeded += 1;
    else this.snapshot.signup.failed += 1;
  }

  getSnapshot(): MetricsSnapshot {
    return JSON.parse(JSON.stringify(this.snapshot));
  }
}

export function defaultLogger(event: LogEvent) {
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ...event });
  if (event.level === 'error') console.error(line);
  else if (event.level === 'warn') console.warn(line);
  else console.info(line);
}
