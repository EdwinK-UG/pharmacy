/**
 * R2-P1: the fast base64 gives exactly what the old code gave, and refuses exactly what it
 * refused, on every path the runtime may take (native `toBase64`/`fromBase64`, `Buffer`, `btoa`).
 */
import { describeBase64Matrix } from './base64-matrix.testkit.js';

describeBase64Matrix(() => import('./base64.js'));
