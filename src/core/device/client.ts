/**
 * Request/response client over any byte transport (Web Bluetooth, mock, ...).
 * One request in flight at a time; replies are matched by command id and an
 * optional predicate. COMM_PRINT messages from the firmware are collected.
 */
import { COMM } from '../protocol/commands.js';
import { encodePacket, PacketDecoder } from '../protocol/packet.js';

export interface Transport {
  /** Send raw framed bytes. The transport splits them to its own write size. */
  send(bytes: Uint8Array): Promise<void>;
  /** Register the receiver for raw bytes (any chunking). */
  onReceive(cb: (bytes: Uint8Array) => void): void;
  onDisconnect(cb: () => void): void;
  close(): Promise<void>;
  /** Human label, e.g. the Bluetooth device name. */
  readonly label: string;
}

export class TimeoutError extends Error {}
export class DisconnectedError extends Error {}

interface Pending {
  match: (p: Uint8Array) => boolean;
  resolve: (p: Uint8Array) => void;
  reject: (e: Error) => void;
}

export class VescClient {
  private decoder = new PacketDecoder();
  private pending: Pending | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private connected = true;
  /** Text the firmware printed (COMM_PRINT), newest last. */
  readonly prints: string[] = [];
  /** Packets nobody asked for (useful for diagnostics). */
  unsolicited = 0;

  constructor(readonly transport: Transport) {
    transport.onReceive((bytes) => {
      for (const p of this.decoder.push(bytes)) this.dispatch(p);
    });
    transport.onDisconnect(() => {
      this.connected = false;
      this.pending?.reject(new DisconnectedError('The board disconnected'));
      this.pending = null;
    });
  }

  get isConnected() {
    return this.connected;
  }

  private dispatch(p: Uint8Array) {
    if (p[0] === COMM.PRINT) {
      this.prints.push(new TextDecoder().decode(p.subarray(1)).replace(/\0+$/, ''));
      if (this.prints.length > 50) this.prints.shift();
      return;
    }
    if (this.pending && this.pending.match(p)) {
      const { resolve } = this.pending;
      this.pending = null;
      resolve(p);
    } else {
      this.unsolicited++;
    }
  }

  /**
   * Send `payload` and wait for a reply whose first byte is `replyCmd` and
   * that passes `extra`. `retries` re-sends on timeout (reads only).
   */
  request(
    payload: Uint8Array,
    opts: { replyCmd: number; extra?: (p: Uint8Array) => boolean; timeoutMs?: number; retries?: number },
  ): Promise<Uint8Array> {
    const run = async () => {
      const tries = (opts.retries ?? 0) + 1;
      let lastErr: Error = new TimeoutError('No reply');
      for (let i = 0; i < tries; i++) {
        if (!this.connected) throw new DisconnectedError('The board is not connected');
        try {
          return await this.once(payload, opts.replyCmd, opts.extra, opts.timeoutMs ?? 1500);
        } catch (e) {
          lastErr = e as Error;
          if (!(e instanceof TimeoutError)) throw e;
        }
      }
      throw lastErr;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private once(payload: Uint8Array, replyCmd: number, extra: ((p: Uint8Array) => boolean) | undefined, timeoutMs: number) {
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.resolve === done) this.pending = null;
        const inner = payload[0] === COMM.FORWARD_CAN ? ` (via CAN id ${payload[1]})` : '';
        const cmd = payload[0] === COMM.FORWARD_CAN ? payload[2] : payload[0];
        reject(new TimeoutError(`No reply to command ${cmd}${inner} within ${timeoutMs} ms`));
      }, timeoutMs);
      const done = (p: Uint8Array) => {
        clearTimeout(timer);
        resolve(p);
      };
      this.pending = {
        match: (p) => p[0] === replyCmd && (!extra || extra(p)),
        resolve: done,
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.transport.send(encodePacket(payload)).catch((e: Error) => {
        clearTimeout(timer);
        this.pending = null;
        reject(e);
      });
    });
  }

  async close() {
    this.connected = false;
    await this.transport.close();
  }
}
