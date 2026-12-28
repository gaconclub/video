// Chạy web gốc (web/src/worker.js) trên máy nhà; thư mục này đóng vai kho GitHub.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
import { spawn } from 'node:child_process'; import { register } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url'; import { Readable } from 'node:stream';

const ROOT = path.dirname(fileURLToPath(import.meta.url)), DATA = path.join(ROOT, 'du_lieu'), REL = path.join(DATA, 'releases');
fs.mkdirSync(REL, { recursive: true });
register('data:text/javascript,' + encodeURIComponent(`
import fs from 'node:fs';
export async function load(url, ctx, next) {
  if (url.endsWith('.html')) return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(fs.readFileSync(new URL(url), 'utf8')) };
  if (url.endsWith('/worker.js')) return { format: 'module', shortCircuit: true, source: fs.readFileSync(new URL(url), 'utf8') };
  return next(url, ctx);
}`));
const worker = (await import(pathToFileURL(path.join(ROOT, 'web/src/worker.js')))).default;

const win = process.platform === 'win32';
const PY = process.env.PY || path.join(ROOT, 'venv', win ? 'Scripts/python.exe' : 'bin/python');
const MAY = {
  'render.yml': ['job', o => ['engine/lam_video.py', o.job, o.out]],
  'ke-chuyen.yml': ['kc', o => ['ke_chuyen/dung_phim.py', o.job, o.out]],
  'kich-tinh.yml': ['kt', o => ['tong_tai/lam_phim.py', o.job, o.out]],
  'anime.yml': ['am', o => ['anime/lam_phim.py', o.job, o.out]],
  'phim-hay.yml': ['ph', o => ['chay_web.py', o.job, o.out], 'phim_hay/phim3'],
  'nghe-thu.yml': ['nghe', o => ['engine/nghe_thu.py', o.out]],
};
const runs = [], cho = []; let dang = 0;

function chay(args, cwd, log) {
  return new Promise(done => {
    const bin = path.dirname(PY);
    const p = spawn(PY, ['-u', ...args], { cwd, env: { ...process.env, PYTHONUTF8: '1', SO_LUOT: '2', PATH: bin + path.delimiter + process.env.PATH } });
    for (const s of [p.stdout, p.stderr]) s.on('data', d => { fs.appendFileSync(log, d); process.stdout.write(d); });
    p.on('error', e => { fs.appendFileSync(log, String(e)); done(1); });
    p.on('close', done);
  });
}
async function bom() {
  if (dang >= 2 || !cho.length) return;
  dang++;
  const { run, inputs, loai, argv, cwd } = cho.shift();
  try {
    run.status = 'in_progress'; run.run_started_at = new Date().toISOString();
    const work = path.join(DATA, 'viec', `${loai}-${run.id}`), out = path.join(work, 'out');
    fs.mkdirSync(out, { recursive: true });
    const job = path.join(work, 'job.json');
    fs.writeFileSync(job, inputs.job || '{}');
    const code = await chay(argv({ job, out }), path.join(ROOT, cwd || '.'), path.join(work, 'log.txt'));
    let info = { ok: false, error: `Máy dựng bị lỗi. Xem du_lieu/viec/${loai}-${run.id}/log.txt` };
    try { info = JSON.parse(fs.readFileSync(path.join(out, 'info.json'), 'utf8')); } catch {}
    const tag = loai === 'nghe' ? 'giong-mau' : `${loai}-${inputs.job_id}`;
    if (loai === 'nghe') info = {};
    for (const [a, b] of [['video.mp4', info.file], ['video_ngang.mp4', info.file_ngang]])
      if (b && a !== b && fs.existsSync(path.join(out, a))) fs.renameSync(path.join(out, a), path.join(out, path.basename(b)));
    const dir = path.join(REL, tag);
    fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir);
    for (const f of fs.readdirSync(out)) if (/\.(mp4|jpg|m4a|json)$/.test(f)) fs.copyFileSync(path.join(out, f), path.join(dir, f));
    fs.writeFileSync(path.join(dir, '_body.txt'), JSON.stringify(info));
    run.conclusion = code === 0 ? 'success' : 'failure';
  } catch (e) { console.error(e); run.conclusion = 'failure'; }
  run.status = 'completed'; dang--; bom();
}

const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
function release(tag) {
  const d = path.join(REL, tag);
  if (!fs.existsSync(path.join(d, '_body.txt'))) return null;
  const at = fs.statSync(d).mtime.toISOString();
  return { id: tag, tag_name: tag, body: fs.readFileSync(path.join(d, '_body.txt'), 'utf8'), published_at: at, created_at: at,
    assets: fs.readdirSync(d).filter(n => n !== '_body.txt').map(n => ({ id: encodeURIComponent(`${tag}~${n}`), name: n })) };
}
function file(f, range) {
  const size = fs.statSync(f).size, m = /bytes=(\d*)-(\d*)/.exec(range || '');
  let a = 0, b = size - 1;
  if (m) { if (m[1]) { a = +m[1]; if (m[2]) b = Math.min(+m[2], b); } else a = Math.max(0, size - +m[2]); }
  const h = { 'content-length': String(b - a + 1) };
  if (m) h['content-range'] = `bytes ${a}-${b}/${size}`;
  return new Response(size ? Readable.toWeb(fs.createReadStream(f, { start: a, end: b })) : null, { status: m ? 206 : 200, headers: h });
}
let henKho;
function contents(rel, opt) {
  const f = path.resolve(ROOT, decodeURIComponent(rel));
  if (!f.startsWith(ROOT + path.sep)) return J({}, 403);
  if (opt.method === 'PUT' || opt.method === 'DELETE') {
    if (opt.method === 'PUT') { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.from(JSON.parse(opt.body).content, 'base64')); }
    else fs.rmSync(f, { force: true });
    if (rel.startsWith('engine/assets/kho_moi/')) { clearTimeout(henKho); henKho = setTimeout(() => chay(['engine/xu_ly_kho.py'], ROOT, path.join(DATA, 'kho.log')), 4000); }
    return J({ content: { sha: 'local' } });
  }
  if (!fs.existsSync(f)) return J({}, 404);
  if (fs.statSync(f).isDirectory()) return J(fs.readdirSync(f, { withFileTypes: true }).map(e => ({ name: e.name, path: `${rel}/${e.name}`, type: e.isDirectory() ? 'dir' : 'file', sha: 'local', size: e.isDirectory() ? 0 : fs.statSync(path.join(f, e.name)).size })));
  if (new Headers(opt.headers).get('accept') === 'application/vnd.github.raw') return new Response(fs.readFileSync(f));
  return J({ name: path.basename(f), sha: 'local', content: fs.readFileSync(f).toString('base64'), encoding: 'base64' });
}
function github(url, opt) {
  const p = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, ''); let m;
  if ((m = p.match(/^\/contents\/(.*)$/))) return contents(m[1], opt);
  if ((m = p.match(/^\/releases\/tags\/([\w-]+)$/))) { const r = release(m[1]); return r ? J(r) : J({}, 404); }
  if ((m = p.match(/^\/releases\/assets\/(.+)$/))) return new Response(null, { status: 302, headers: { location: 'local:' + m[1] } });
  if ((m = p.match(/^\/releases\/([\w-]+)$/)) && opt.method === 'DELETE') { fs.rmSync(path.join(REL, m[1]), { recursive: true, force: true }); return new Response(null, { status: 204 }); }
  if (p === '/releases') return J(+(url.searchParams.get('page') || 1) > 1 ? [] : fs.readdirSync(REL).map(release).filter(Boolean));
  if ((m = p.match(/^\/actions\/workflows\/([\w.-]+)\/dispatches$/))) {
    const may = MAY[m[1]]; if (!may) return J({}, 404);
    const inputs = JSON.parse(opt.body).inputs || {}, [loai, argv, cwd] = may;
    const run = { id: Date.now(), display_title: `${loai} ${inputs.job_id}`, status: 'queued', created_at: new Date().toISOString(), wf: m[1] };
    runs.unshift(run); cho.push({ run, inputs, loai, argv, cwd }); bom();
    return new Response(null, { status: 204 });
  }
  if ((m = p.match(/^\/actions\/workflows\/([\w.-]+)\/runs$/))) return J({ workflow_runs: runs.filter(r => r.wf === m[1]) });
  return J({}, 404);
}
const thatFetch = globalThis.fetch;
globalThis.fetch = async (input, opt = {}) => {
  const s = String(input.url || input);
  if (s.startsWith('local:')) { const [tag, name] = decodeURIComponent(s.slice(6)).split('~'); return file(path.join(REL, tag, path.basename(name)), new Headers(opt.headers).get('range')); }
  if (s.startsWith('https://api.github.com/')) return github(new URL(s), opt);
  const ph = s.match(/raw\.githubusercontent\.com\/[^/]+\/Phim-hay\/[^/]+\/(.+)$/);
  if (ph) { const f = path.join(ROOT, 'phim_hay', decodeURIComponent(ph[1])); if (fs.existsSync(f)) return new Response(fs.readFileSync(f)); }
  return thatFetch(input, opt);
};

const env = { REPO: 'kenhgt247/video', GH_TOKEN: 'local', PH_REF: 'main', APP_PASSWORD: process.env.APP_PASSWORD || '123456',
  CLAUDE_KEY: process.env.CLAUDE_KEY, SUPADATA_KEY: process.env.SUPADATA_KEY };
const PORT = +(process.env.PORT || 8787);
http.createServer(async (req, res) => {
  try {
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(await req.toArray());
    const r = await worker.fetch(new Request(`http://localhost:${PORT}${req.url}`, { method: req.method, headers: req.headers, body }), env);
    const h = Object.fromEntries(r.headers);
    if (h['set-cookie']) h['set-cookie'] = h['set-cookie'].replace('; Secure', '');
    res.writeHead(r.status, h);
    if (r.body) Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res); else res.end();
  } catch (e) { console.error(e); res.writeHead(500); res.end(String(e)); }
}).listen(PORT, '127.0.0.1', () => console.log(`Mở http://localhost:${PORT}  (mật khẩu: ${env.APP_PASSWORD})`));
