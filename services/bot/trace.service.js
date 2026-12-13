// dashboard diagram-er jonno last 30 ta run-er step-wise log (memory-te)
const logs = [];

function start(meta) {
  const t = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), at: Date.now(), meta, steps: {}, error: null, done: false, ms: 0 };
  logs.unshift(t);
  if (logs.length > 30) logs.pop();
  return {
    begin(n) { t.steps[n] = { status: 'running', t0: Date.now() }; },
    end(n, ok = true) {
      const s = t.steps[n] || (t.steps[n] = { t0: Date.now() });
      s.status = ok ? 'done' : 'error';
      s.ms = Date.now() - s.t0;
    },
    fail(e) { t.error = String(e.message || e).slice(0, 300); },
    finish() { t.done = true; t.ms = Date.now() - t.at; },
  };
}

module.exports = { start, logs };
