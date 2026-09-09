import type { PlannerRequest, FillAction } from '../protocol';
import type { AutofillRequest, AutofillPlan } from '../autofill-protocol';
export function requestValid(value: unknown): value is PlannerRequest;
export function actionValid(value: unknown): value is FillAction;
export function autofillRequestValid(value: unknown): value is AutofillRequest;
export function autofillPlanValid(value: unknown): value is AutofillPlan;
