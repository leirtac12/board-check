import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const motorXml = readFileSync(join(root, 'fixtures/atom_motor.xml'), 'utf8');
export const refloatXml = readFileSync(join(root, 'fixtures/atom_refloat.xml'), 'utf8');
export const adv2RefloatXml = readFileSync(join(root, 'fixtures/adv2_refloat_dado.xml'), 'utf8');
export const adv1AppXml = readFileSync(join(root, 'fixtures/adv1_appcfg_dado.xml'), 'utf8');
