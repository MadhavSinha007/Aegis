import Ajv from 'ajv';
import standaloneCode from 'ajv/dist/standalone/index.js';
import { readFile, mkdir, writeFile } from 'node:fs/promises';

// --- existing protocol validators (Protocol 2 / 3) ------------------------------------------
const schema = JSON.parse(await readFile(new URL('../shared/protocol.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv({ code: { source: true, esm: true } });
ajv.addSchema(schema);
const code = standaloneCode(ajv, {
  requestValid: 'urn:privacy-agent:protocol#/definitions/request',
  actionValid: 'urn:privacy-agent:protocol#/definitions/action',
  autofillRequestValid: 'urn:privacy-agent:protocol#/definitions/autofillRequest',
  autofillPlanValid: 'urn:privacy-agent:protocol#/definitions/autofillPlan',
});
await mkdir(new URL('../extension/generated/', import.meta.url), { recursive: true });
await writeFile(new URL('../extension/generated/validators.js', import.meta.url), code);

// --- planner contract: SanitizedContext (A) + ActionPlan (B) -------------------------------
// One source of truth (contract/*.schema.json) -> Ajv standalone validators for the
// extension, hand-checked TS + Python types below held to the same shapes by tests.
const contextSchema = JSON.parse(await readFile(new URL('../contract/sanitized-context.schema.json', import.meta.url), 'utf8'));
const planSchema = JSON.parse(await readFile(new URL('../contract/action-plan.schema.json', import.meta.url), 'utf8'));
const cajv = new Ajv({ code: { source: true, esm: true }, allowUnionTypes: true });
cajv.addSchema(contextSchema);
cajv.addSchema(planSchema);
const contractCode = standaloneCode(cajv, {
  sanitizedContextValid: 'urn:privacy-agent:contract:sanitized-context',
  actionPlanValid: 'urn:privacy-agent:contract:action-plan',
});
await writeFile(new URL('../extension/generated/contract-validators.js', import.meta.url), contractCode);
await writeFile(
  new URL('../extension/generated/contract-validators.d.ts', import.meta.url),
  'export function sanitizedContextValid(data: unknown): boolean;\n' +
  'export function actionPlanValid(data: unknown): boolean;\n' +
  'export namespace sanitizedContextValid { let errors: null | object[]; }\n' +
  'export namespace actionPlanValid { let errors: null | object[]; }\n',
);

console.log('contract: generated protocol + SanitizedContext/ActionPlan validators');
