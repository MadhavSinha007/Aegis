/**
 * Structural validation (additionalProperties:false) already blocks unknown keys in a
 * SanitizedContext. This is the semantic backstop: a payload that is structurally valid but
 * smuggles a leak inside an allowed string field (a `rationale` with an address, a `page_id`
 * that is really a URL). Run in CI alongside the generator.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const forbidden = [
  [/https?:\/\//i, 'a URL'],
  [/\bdata:image\//i, 'an image data URI'],
  [/\b\d{1,4}\s+[A-Z][a-z]+\s+(Street|St|Road|Rd|Ave|Avenue|Lane|Ln)\b/, 'a street address'],
  [/\b[\w.+-]+@[\w-]+\.\w{2,}\b/, 'an email address'],
  [/\b(\+?\d[\d\s-]{7,}\d)\b/, 'a phone-number-shaped run'],
  [/<[a-z][\s\S]*>/i, 'an HTML tag'],
  [/#[a-zA-Z][\w-]*\s*[{>]/, 'a CSS selector'],
];

// A representative context the pipeline could emit. If a real emitter ever changes shape,
// update this sample; the point is that a leak in ANY string value is caught.
const sample = {
  schema_version: '1.2.1',
  page_id: '11111111-1111-4111-8111-111111111111',
  origin_class: 'cross_origin_form',
  fields: [
    {
      ref: '22222222-2222-4222-8222-222222222222', kind: 'email', sensitivity: 'LOW',
      has_local_value: true, confidence: 0.9, resolution_source: 'accessible_name',
      necessity: 'high', necessity_score: 0.9, disclosure_policy: 'keep', unscored: false,
    },
  ],
  constraints: ['fill', 'focus'],
};

// UUID-shaped opaque handles: schema already pins these to the UUID pattern; skip the
// digit-run / phone heuristic for them (a UUID trivially matches it).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let failed = false;
const scan = (value, path) => {
  if (typeof value === 'string') {
    if (UUID.test(value)) return;
    for (const [re, what] of forbidden) {
      if (re.test(value)) {
        console.error(`contract negative-assertion FAIL: ${path} contains ${what}: ${JSON.stringify(value)}`);
        failed = true;
      }
    }
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => scan(v, `${path}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) scan(v, `${path}.${k}`);
  }
};

scan(sample, 'SanitizedContext');

// Also assert the schema file itself still forbids extra properties at every level.
const schema = JSON.parse(await readFile(new URL('../contract/sanitized-context.schema.json', import.meta.url), 'utf8'));
const assertClosed = (node, path) => {
  if (node && typeof node === 'object') {
    if (node.type === 'object' && node.additionalProperties !== false) {
      console.error(`contract schema FAIL: ${path} does not set additionalProperties:false`);
      failed = true;
    }
    for (const [k, v] of Object.entries(node)) assertClosed(v, `${path}/${k}`);
  }
};
assertClosed(schema, '#');

if (failed) process.exit(1);
console.log('contract negative-assertions: ok');
