// Long Claude jobs run in the background. A web request that takes more than about 100 seconds
// is cut off by Cloudflare (and by phones that lock the screen), and the owner sees an error
// even though the work goes on. So these requests answer at once with 202 {job: 'running'};
// the route itself runs as before, its answer is kept, and the page asks for it every few
// seconds (lib.js api() does this by itself). History still records the job as one change,
// because its middleware runs after this one and wraps the same res.json.
import { Router } from 'express';

const JOBS = /^\/(autopilot|repair|yearend\/finish|review|ai\/sort|import)$/;
const jobs = new Map(); // `${bookId}:${path}` -> { state, status, body, started, finished }
const KEEP_MS = 60 * 60 * 1000;

// A running job says how far it has got ("Reading statement 5 of 24"), for the page to show.
export function jobNote(bookId, note) {
  for (const [k, j] of jobs) if (k.startsWith(`${bookId}:`) && j.state === 'running') j.note = note;
}

export function runningJobs(bookId) {
  return [...jobs.entries()].filter(([k, j]) => k.startsWith(`${bookId}:`) && j.state === 'running')
    .map(([k, j]) => ({ path: k.slice(String(bookId).length + 1), seconds: Math.round((Date.now() - j.started) / 1000), note: j.note || '' }))
    .filter(j => !['/preview', '/import'].includes(j.path)); // their results live in the page that asked for them
}

export function jobRoutes() {
  const r = Router();
  const B = '/api/b/:bookId';

  r.get(`${B}/job`, (req, res) => {
    const j = jobs.get(`${req.book.id}:${String(req.query.path || '')}`);
    if (!j) return res.json({ job: 'gone' });
    if (j.state === 'running') return res.json({ job: 'running', seconds: Math.round((Date.now() - j.started) / 1000), note: j.note || '' });
    res.json({ job: 'done', status: j.status, body: j.body });
  });

  r.use(B, (req, res, next) => (req.method === 'POST' && JOBS.test(req.path) ? asJob(req, res, next) : next()));
  return r;
}

// Run the rest of this request as a background job. Use it inline after an upload has been
// fully received (e.g. after multer), so the page never stops sending a file part way.
export function asJob(req, res, next) {
    const path = (req.originalUrl.split('?')[0].match(/^\/api\/b\/[^/]+(\/.*)$/) || [])[1] || req.path;
    const key = `${req.book.id}:${path}`;
    if (jobs.get(key)?.state === 'running') return res.status(202).json({ job: 'running', already: true });
    const job = { state: 'running', status: 200, started: Date.now() };
    jobs.set(key, job);
    res.status(202).json({ job: 'running' });
    // From here on the route's answer goes to the job, not the (already answered) request.
    const done = body => {
      if (job.state !== 'running') return res;
      Object.assign(job, { state: 'done', body, finished: Date.now() });
      setTimeout(() => { if (jobs.get(key) === job) jobs.delete(key); }, KEEP_MS).unref?.();
      return res;
    };
    res.status = code => { job.status = code; res.statusCode = code; return res; };
    res.json = done;
    res.send = done;
    res.end = () => res;
    res.set = res.setHeader = res.type = () => res;
    next();
}
