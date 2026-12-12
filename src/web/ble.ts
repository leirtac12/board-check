/**
 * Web Bluetooth transport for the VESC BLE module (Nordic UART Service).
 * Writes go out in 20-byte chunks with write-without-response, one at a
 * time, exactly like VESC Tool's own BLE code (bleuart.cpp).
 */
import type { Transport } from '../core/device/client.js';

export const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // we write here
const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // board notifies here
const CHUNK = 20;

type BT = {
  getAvailability?: () => Promise<boolean>;
  requestDevice: (o: unknown) => Promise<any>;
};

function bluetooth(): BT | undefined {
  return (navigator as unknown as { bluetooth?: BT }).bluetooth;
}

export async function bluetoothSupport(): Promise<'ok' | 'no-api' | 'off'> {
  const bt = bluetooth();
  if (!bt || !window.isSecureContext) return 'no-api';
  try {
    if (bt.getAvailability && !(await bt.getAvailability())) return 'off';
  } catch {
    /* some browsers throw; assume available */
  }
  return 'ok';
}

export class WebBluetoothTransport implements Transport {
  private rx: ((b: Uint8Array) => void) | null = null;
  private disc: (() => void) | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(private device: any, private rxChar: any, readonly label: string) {}

  /** Opens the browser's device picker. `showAll` lists every nearby device. */
  static async connect(showAll = false): Promise<WebBluetoothTransport> {
    const bt = bluetooth();
    if (!bt) throw new Error('This browser cannot use Bluetooth. Use Chrome on Android or a desktop computer.');
    const device = await bt.requestDevice(
      showAll ? { acceptAllDevices: true, optionalServices: [NUS_SERVICE] } : { filters: [{ services: [NUS_SERVICE] }], optionalServices: [NUS_SERVICE] },
    );
    const server = await device.gatt.connect();
    let service;
    try {
      service = await server.getPrimaryService(NUS_SERVICE);
    } catch {
      device.gatt.disconnect();
      throw new Error(`"${device.name ?? 'This device'}" is not a VESC Bluetooth module.`);
    }
    const rxChar = await service.getCharacteristic(NUS_RX);
    const txChar = await service.getCharacteristic(NUS_TX);
    const t = new WebBluetoothTransport(device, rxChar, device.name || 'VESC board');
    txChar.addEventListener('characteristicvaluechanged', (ev: any) => {
      const dv: DataView = ev.target.value;
      t.rx?.(new Uint8Array(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength)));
    });
    await txChar.startNotifications();
    device.addEventListener('gattserverdisconnected', () => t.disc?.());
    return t;
  }

  onReceive(cb: (b: Uint8Array) => void) { this.rx = cb; }
  onDisconnect(cb: () => void) { this.disc = cb; }

  send(bytes: Uint8Array): Promise<void> {
    const job = async () => {
      for (let i = 0; i < bytes.length; i += CHUNK) {
        const part = bytes.slice(i, i + CHUNK);
        if (this.rxChar.writeValueWithoutResponse) await this.rxChar.writeValueWithoutResponse(part);
        else await this.rxChar.writeValue(part);
      }
    };
    const p = this.writeChain.then(job, job);
    this.writeChain = p.catch(() => undefined);
    return p;
  }

  async close() {
    try {
      this.device.gatt?.disconnect();
    } catch {
      /* already gone */
    }
  }
}
