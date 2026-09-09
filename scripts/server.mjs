import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT || 8171);
const REPO = resolve('.');
const WEB = join(REPO, 'web');
const FIXTURES = join(REPO, 'fixtures');

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname;

  // Enable CORS headers for extension and local calls
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (pathname === '/' || pathname === '/index.html') {
      const data = await readFile(join(WEB, 'index.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': CSP,
        'Cache-Control': 'no-store',
      });
      res.end(data);
      return;
    }

    if (pathname === '/app.js') {
      const data = await readFile(join(WEB, 'app.js'));
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
      return;
    }

    if (pathname === '/app.css') {
      const data = await readFile(join(WEB, 'app.css'));
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(data);
      return;
    }

    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', plannerMode: 'deterministic' }));
      return;
    }

    if (pathname === '/api/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [{ id: 'qwen-local', name: 'Qwen', location: 'local', ready: true }],
      }));
      return;
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          const messages = parsed.messages || [];
          const lastMsg = messages[messages.length - 1]?.content || '';
          
          let reply = "I am Qwen running locally in your Aegis workspace. All perception and PII redaction runs on your device before any action is planned.";
          if (lastMsg.toLowerCase().includes('privacy')) {
            reply = "Aegis runs on-device perception (PP-OCRv4 + DOM analysis) locally. It redacts sensitive data (like PII and credentials) into synthetic vault placeholders before anything leaves your browser.";
          } else if (lastMsg.toLowerCase().includes('hello') || lastMsg.toLowerCase().includes('hi')) {
            reply = "Hello! I am your local privacy-preserving assistant. You can ask questions about the project or test the browser automation demo in the /fixture endpoint.";
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ reply, provider: 'qwen-local' }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON' }));
        }
      });
      return;
    }

    if (pathname === '/fixture') {
      const variant = url.searchParams.get('variant');
      const filename = variant === 'preview' ? 'preview-supported.html'
        : variant === 'preview-multi' ? 'preview-multiline.html'
        : 'checkout.html';
      const data = await readFile(join(FIXTURES, filename));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(data);
      return;
    }

    if (pathname === '/autofill-demo') {
      const data = await readFile(join(FIXTURES, 'autofill-demo.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(data);
      return;
    }

    if (pathname === '/scan' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const summary = JSON.parse(body);
          const pct = Math.round(Math.min(100.0, (summary.opaquePixels / summary.viewportPixels) * 100.0) * 100) / 100;
          const within = pct <= 20.0;
          const verdict = {
            protocol: 1,
            pixelBudgetPct: pct,
            withinBudget: within,
            pixelPassRegions: summary.opaqueRegions || 0,
            sensitiveFields: (summary.sensitiveHigh || 0) + (summary.sensitiveLow || 0),
            note: within ? 'within pixel budget' : 'pixel budget exceeded: opaque-region filter likely too loose',
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(verdict));
        } catch (e) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid planner request' }));
        }
      });
      return;
    }

    if (pathname === '/plan' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const reqObj = JSON.parse(body);
          const fillAction = {
            action: 'fill',
            actionId: randomUUID(),
            taskId: reqObj.taskId,
            observationId: reqObj.observationId,
            target: reqObj.target,
            valueRef: reqObj.valueRef,
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(fillAction));
        } catch (e) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid planner request' }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(`Internal Server Error: ${err.message}`);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Backend server running on http://127.0.0.1:${PORT}`);
  console.log(`Chat UI:      http://localhost:${PORT}/`);
  console.log(`Browser demo: http://localhost:${PORT}/fixture`);
});
