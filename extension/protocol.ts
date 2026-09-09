import { requestValid, actionValid } from './generated/validators.js';
import type { Binding } from './task';

export interface PlannerRequest {
  protocol: 2; taskId: string; observationId: string; target: string;
  fieldKind: 'shipping-address'; valueRef: 'ADDRESS_1';
  scene: { pageKind: 'checkout' | 'form' | 'unknown'; goal: 'fill-shipping-address';
    controls: [{ target: string; fieldKind: 'shipping-address'; state: 'empty' }];
    privateCapabilities: [{ valueRef: 'ADDRESS_1'; kind: 'address'; available: true }];
    localVision: { status: 'passed'; textPresence: 'detected' | 'not-detected'; preview: 'local-only-best-effort'; pixelsShared: false; ocrTextShared: false };
    allowedActions: ['fill'] };
}
export interface FillAction {
  action: 'fill'; actionId: string; taskId: string; observationId: string;
  target: string; valueRef: 'ADDRESS_1';
}

/** The only constructor for planner payloads. No page-controlled strings. */
export function buildPayload(binding: Binding, facts: { pageKind: 'checkout' | 'form' | 'unknown'; textPixels: number }): PlannerRequest {
  if (!Number.isFinite(facts.textPixels) || facts.textPixels < 0) throw new Error('Invalid vision');
  const result: PlannerRequest = {
    protocol: 2, taskId: binding.taskId, observationId: binding.observationId,
    target: binding.target, fieldKind: 'shipping-address', valueRef: 'ADDRESS_1',
    scene: { pageKind: facts.pageKind, goal: 'fill-shipping-address',
      controls: [{ target: binding.target, fieldKind: 'shipping-address', state: 'empty' }],
      privateCapabilities: [{ valueRef: 'ADDRESS_1', kind: 'address', available: true }],
      localVision: { status: 'passed', textPresence: facts.textPixels > 0 ? 'detected' : 'not-detected', preview: 'local-only-best-effort', pixelsShared: false, ocrTextShared: false }, allowedActions: ['fill'] },
  };
  if (!requestValid(result)) throw new Error('Invalid observation');
  return result;
}
export function parseAction(value: unknown): FillAction {
  if (!actionValid(value)) throw new Error('Invalid planner action');
  return value;
}
