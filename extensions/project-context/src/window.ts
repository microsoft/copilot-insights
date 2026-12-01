// Window registration with the local forwarder's window gate (window-scoped collection).
import { CONTROL_PORT } from './forwarder.ts';
import { UNSPECIFIED, type Fetcher, type Marker } from './context.ts';

export const REGISTRATION_TTL_SECONDS = 90;

/** Whether the running forwarder has a window gate that accepts this token. */
export async function gateAvailable(fetcher: Fetcher, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  try {
    const response = await fetcher(`http://127.0.0.1:${CONTROL_PORT}/v1/status`, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(3000), headers: { 'X-Copilot-Insights-Token': token } });
    return response.ok;
  } catch { return false; }
}

export type WindowRegistration = 'registered' | 'unregistered' | 'failed';

async function control(fetcher: Fetcher, token: string, method: 'PUT' | 'DELETE', sessionId: string, body?: unknown): Promise<boolean> {
  try {
    const response = await fetcher(`http://127.0.0.1:${CONTROL_PORT}/v1/windows/${encodeURIComponent(sessionId)}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'X-Copilot-Insights-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return response.status === 204;
  } catch { return false; }
}

/**
 * Keeps one window's registration in step with its project marker. The start of a registration is the window's start
 * when the marker already existed as the window opened, otherwise the moment the companion first saw it; records
 * before that start are dropped on the device.
 */
export class WindowRegistrar {
  private current: { project: string; start: number } | undefined;
  private registeredOnce = false;
  private readonly sessionId: string;
  private readonly windowStart: number;
  private readonly initialProject: string | undefined;
  private readonly fetcher: Fetcher;
  private readonly now: () => number;

  constructor(sessionId: string, windowStart: number, initial: Marker, fetcher: Fetcher, now: () => number = Date.now) {
    this.sessionId = sessionId;
    this.windowStart = windowStart;
    this.initialProject = initial.optedIn ? initial.project ?? UNSPECIFIED : undefined;
    this.fetcher = fetcher;
    this.now = now;
  }

  get registered() { return this.current !== undefined; }

  async sync(marker: Marker, token: string): Promise<WindowRegistration> {
    if (!marker.optedIn) return this.clear(token);
    const project = marker.project ?? UNSPECIFIED;
    if (this.current?.project !== project) {
      const start = !this.registeredOnce && project === this.initialProject ? this.windowStart : this.now();
      this.current = { project, start };
    }
    this.registeredOnce = true;
    return await control(this.fetcher, token, 'PUT', this.sessionId, { project, startTime: this.current.start, ttlSeconds: REGISTRATION_TTL_SECONDS })
      ? 'registered' : 'failed';
  }

  async clear(token: string | undefined): Promise<WindowRegistration> {
    if (!this.current) return 'unregistered';
    this.current = undefined;
    if (token) await control(this.fetcher, token, 'DELETE', this.sessionId);
    return 'unregistered';
  }
}
