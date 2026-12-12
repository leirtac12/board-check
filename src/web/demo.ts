/**
 * Demo board: a simulated Floatwheel Atom built from the real exports in
 * fixtures/. Loaded only when the user picks "Try a demo board".
 */
import motorXml from '../../fixtures/atom_motor.xml?raw';
import refloatXml from '../../fixtures/atom_refloat.xml?raw';
import refloatParamsXml from '../../defs/refloat_1.3.1_settings.xml?raw';
import { buildMockBoard } from '../core/device/demo.js';
import type { MockBoard } from '../core/device/mock.js';
import { deflate } from './zlib.js';

export async function createDemoBoard(): Promise<MockBoard> {
  return buildMockBoard({ motorXml, refloatXml, refloatParamsXml }, deflate, { latencyMs: 40, live: { vIn: 88.6 } });
}
