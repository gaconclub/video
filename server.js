import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = __dirname;

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const env = {
  APP_PASSWORD: process.env.APP_PASSWORD || '',
  GH_TOKEN: process.env.GH_TOKEN || '',
  REPO: process.env.REPO || 'gaconclub/video',
  PH_REF: process.env.PH_REF || 'main',
  CLAUDE_KEY: process.env.CLAUDE_KEY || '',
  SUPADATA_KEY: process.env.SUPADATA_KEY || '',
};

const hasGitHub = () => Boolean(env.GH_TOKEN && env.REPO);

const WF = 'render.yml';
const KC_WF = 'ke-chuyen.yml';
const PH_WF = 'phim-hay.yml';
const AM_WF = 'anime.yml';
const KT_WF = 'kich-tinh.yml';

// ---------- Load HTML templates once at startup ----------
const readUtf8 = (rel) => fs.readFile(path.join(ROOT, rel), 'utf8');
const [PAGE, KC_PAGE, PH_PAGE, KT_PAGE, AM_PAGE, SUA_CANH, CHUNG] = await Promise.all([
  readUtf8('web/src/page.html'),
  readUtf8('web/src/ke_chuyen.html'),
  readUtf8('web/src/phim_hay.html'),
  readUtf8('web/src/kich_tinh.html'),
  readUtf8('web/src/anime.html'),
  readUtf8('web/src/sua_canh.html'),
  readUtf8('web/src/chung.html'),
]);

const CHUNG_HEAD = (CHUNG.match(/<style>[\s\S]*?<\/style>/) || [''])[0];
const CHUNG_NAV = (CHUNG.match(/<nav\b[\s\S]*?<\/nav>/) || [''])[0];
const CHUNG_JS = (CHUNG.match(/<script>[\s\S]*?<\/script>/) || [''])[0];
const injectChungTop = (html) => {
  if (/<\/head>/i.test(html) && /<body[^>]*>/i.test(html)) {
    return html
      .replace(/<\/head>/i, () => CHUNG_HEAD + '</head>')
      .replace(/<body[^>]*>/i, (m) => m + CHUNG_NAV + CHUNG_JS);
  }
  return html.replace(/<\/style>/i, () => '</style>' + CHUNG_HEAD + CHUNG_NAV + CHUNG_JS);
};
const injectChrome = (html) =>
  injectChungTop(html).replace(/(<\/body>\s*)?<\/html>\s*$/, () => SUA_CANH + '</body></html>');
const injectChungOnly = (html) => injectChungTop(html);

const AM_SCRIPT_FILES = [
  'nguoi3d', 'mat', 'canh', 'phong', 'phongtro', 'nha', 'dien', 'vai', 'quanmi',
  'do_vat', 'kho', 'canh_duhoc', 'canh_cotich', 'canh_cu', 'canh_them', 'cam_tay',
  'khuon', 'cam_tay2', 'canh_khuon', 'hinh_do', 'dien_vien', 'may', 'ghep_vai', 've_them',
];
const KT_SCRIPT_FILES = [
  'anime/hinh_chung.js', 'anime/may_ve.js', 'tong_tai/nhan_vat.js',
  'tong_tai/kho.js', 'tong_tai/do_vat.js', 'tong_tai/ghep.js', 'tong_tai/may.js',
];
const AM_SCRIPT_RE = /<script src=\/am\/nguoi3d\.js><\/script>[\s\S]*?<script src=\/am\/ve_them\.js><\/script>/;
const KT_SCRIPT_RE = /<script src=\/am\/hinh_chung\.js><\/script>[\s\S]*?<script src="\/kt\/may\.js\?v=2"><\/script>/;
const AM_HTML = AM_PAGE.replace(AM_SCRIPT_RE, '<script src="/am/all.js?v=7"></script>');
const KT_HTML = KT_PAGE.replace(KT_SCRIPT_RE, '<script src="/kt/all.js?v=1"></script>');
const bundleMemo = new Map();
async function sendLocalBundle(res, key, relPaths) {
  const now = Date.now();
  const hit = bundleMemo.get(key);
  if (hit && now - hit.at < 10_000) {
    res.setHeader('content-type', 'text/javascript; charset=utf-8');
    res.setHeader('cache-control', 'private, max-age=3600, stale-while-revalidate=86400');
    return res.send(hit.body);
  }
  try {
    const parts = await Promise.all(relPaths.map(async (rel) => `/* ${rel} */\n` + (await readUtf8(rel)) + '\n;'));
    const body = parts.join('\n');
    bundleMemo.set(key, { at: now, body });
    res.setHeader('content-type', 'text/javascript; charset=utf-8');
    res.setHeader('cache-control', 'private, max-age=3600, stale-while-revalidate=86400');
    return res.send(body);
  } catch {
    return res.status(404).send('Không có');
  }
}

// ---------- In-memory overlays (ephemeral container fallback) ----------
const mem = {
  khoImages: new Map(),      // name -> Buffer (PNG)
  khoMeta: null,             // lazily loaded from engine/assets/kho/_tu_khoa.json
  khoPendingCount: 0,
  truongImages: new Map(),   // `${school}/${file}` -> Buffer
  nhacFiles: new Map(),      // filename -> Buffer
  nhacMeta: null,            // lazily loaded
  phatAm: null,              // lazily loaded
  kcNenImages: new Map(),    // `${id}.jpg` -> Buffer
  kcNenThem: [],             // custom backgrounds metadata
  ktNenImages: new Map(),    // `${id}.jpg` -> Buffer (Kịch tính custom backgrounds)
  ktNenThem: [],             // custom Kịch tính backgrounds metadata
  thuVien: { items: [], overrides: {} }, // custom entries & metadata overrides for /thu-vien
  thuVienImages: new Map(),  // `${id}` -> { buf: Buffer, ct: string }
  giongFiles: new Map(),     // filename -> Buffer
  phUserList: [],            // custom Phim Hay characters
  phUserImages: new Map(),   // filename -> Buffer
  jobs: new Map(),           // `${loai}-${id}` -> { id, loai, title, at, script, error, extra }
};

function checkOrigin(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let originHost = '';
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    res.status(403).json({ error: 'Nguồn yêu cầu không hợp lệ.' });
    return false;
  }
  const allowed = [
    req.headers.host,
    ...String(req.headers['x-forwarded-host'] || '').split(','),
  ]
    .map((h) => String(h || '').trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length && !allowed.includes(originHost)) {
    res.status(403).json({ error: 'Nguồn yêu cầu không khớp máy chủ.' });
    return false;
  }
  return true;
}

function parseSafeImageDataUrl(raw) {
  const m = String(raw || '').match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return { error: 'Ảnh phải là PNG, JPG hoặc WebP.' };
  const ct = m[1];
  const b64 = m[2];
  if (b64.length < 100 || b64.length > 8_000_000) return { error: 'Ảnh trống hoặc quá lớn (tối đa khoảng 6 MB).' };
  const buf = Buffer.from(b64, 'base64');
  const isPng = ct === 'image/png' && buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isJpg = ct === 'image/jpeg' && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp = ct === 'image/webp' && buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!isPng && !isJpg && !isWebp) return { error: 'Nội dung tệp ảnh không hợp lệ.' };
  return { buf, ct };
}

let KHO_MEMO = null;

// ---------- Helpers ----------
function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function cookieVal(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
}

function isAuthed(req) {
  if (!env.APP_PASSWORD) return true; // Open local access in AI Studio preview when no password is set
  const got = cookieVal(req, 'hdvt') || '';
  const expected = sha256(`${env.APP_PASSWORD}|hdvetay`);
  if (got.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

function safeResolve(relPath) {
  const full = path.resolve(ROOT, relPath);
  if (!full.startsWith(ROOT + path.sep) && full !== ROOT) return null;
  return full;
}

async function sendLocalFile(res, relPath, contentType, cacheControl = 'private, max-age=300') {
  const full = safeResolve(relPath);
  if (!full) return res.status(400).send('Đường dẫn không hợp lệ');
  try {
    const data = await fs.readFile(full);
    res.setHeader('content-type', contentType);
    res.setHeader('cache-control', cacheControl);
    return res.send(data);
  } catch (e) {
    if (e && e.code === 'ENOENT') return res.status(404).send('Không có');
    return res.status(500).send('Lỗi đọc tệp');
  }
}

async function listDirSafe(relDir) {
  const full = safeResolve(relDir);
  if (!full) return [];
  try {
    return await fs.readdir(full, { withFileTypes: true });
  } catch {
    return [];
  }
}

function gh(ghPath, opt = {}) {
  return fetch(`https://api.github.com/repos/${env.REPO}${ghPath}`, {
    ...opt,
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      'user-agent': 'hdvetay',
      'x-github-api-version': '2022-11-28',
      accept: 'application/vnd.github+json',
      ...(opt.headers || {}),
    },
  });
}

async function ghJson(ghPath) {
  if (!hasGitHub()) return null;
  const r = await gh(ghPath);
  return r.ok ? r.json() : null;
}

function b64utf8(s) {
  return Buffer.from(s, 'utf8').toString('base64');
}

function parseTitle(script, fallback) {
  const m = String(script || '').match(/^\s*(?:TÊN|TIÊU ĐỀ)\s*:\s*(.+)$/im);
  return m ? m[1].trim().slice(0, 80) : fallback;
}

// ---------- Local / GitHub data helpers ----------
async function getKhoData() {
  if (KHO_MEMO && Date.now() - KHO_MEMO.t < 60000) return KHO_MEMO.d;
  const entries = await listDirSafe('engine/assets/kho');
  const namesSet = new Set(
    entries.filter((e) => e.isFile() && e.name.endsWith('.png')).map((e) => e.name.slice(0, -4))
  );
  for (const k of mem.khoImages.keys()) namesSet.add(k);
  const names = [...namesSet].sort();

  if (!mem.khoMeta) {
    try {
      mem.khoMeta = JSON.parse(await readUtf8('engine/assets/kho/_tu_khoa.json'));
    } catch {
      mem.khoMeta = {};
    }
  }

  const truongDirs = (await listDirSafe('engine/assets/truong')).filter((e) => e.isDirectory()).map((e) => e.name);
  const truong = {};
  for (const id of truongDirs) {
    const files = await listDirSafe(`engine/assets/truong/${id}`);
    const list = files.filter((e) => e.isFile() && /\.(jpe?g|png|webp)$/i.test(e.name)).map((e) => e.name);
    for (const k of mem.truongImages.keys()) {
      if (k.startsWith(`${id}/`)) {
        const fn = k.slice(id.length + 1);
        if (!list.includes(fn)) list.push(fn);
      }
    }
    truong[id] = list;
  }
  for (const k of mem.truongImages.keys()) {
    const [id, fn] = k.split('/');
    if (!truong[id]) truong[id] = [];
    if (!truong[id].includes(fn)) truong[id].push(fn);
  }

  const d = { names, meta: mem.khoMeta, truong };
  KHO_MEMO = { t: Date.now(), d };
  return d;
}

async function getPhatAm() {
  if (!mem.phatAm) {
    try {
      mem.phatAm = JSON.parse(await readUtf8('engine/phat_am.json'));
    } catch {
      mem.phatAm = {};
    }
  }
  return mem.phatAm;
}

async function getNhacMeta() {
  if (!mem.nhacMeta) {
    try {
      mem.nhacMeta = JSON.parse(await readUtf8('engine/assets/nhac/_danh_sach.json'));
    } catch {
      mem.nhacMeta = {};
    }
  }
  return mem.nhacMeta;
}

// ---------- External AI / Transcript helpers ----------
const OFFICIAL = [
  'roc-taiwan.org', 'studyintaiwan.org', 'edu.tw', 'gov.tw',
  'go.kr', 'ac.kr', 'gov.vn', 'mofa.go.kr', 'studyinkorea.go.kr', 'hikorea.go.kr',
];

async function claudeWrite(system, user) {
  const tool = { type: 'web_search_20250305', name: 'web_search', max_uses: 6 };
  let domains = true;
  const blocks = [];
  const call = async (messages, extra = {}) => {
    for (let k = 0; k < 2; k++) {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': env.CLAUDE_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-5-5',
          max_tokens: 12000,
          system,
          messages,
          tools: [domains ? { ...tool, allowed_domains: OFFICIAL } : tool],
          ...extra,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) return d;
      const msg = (d.error && d.error.message) || `Claude lỗi ${r.status}`;
      if (r.status === 400 && domains && /domain/i.test(msg)) { domains = false; continue; }
      if (/credit|balance/i.test(msg)) throw new Error('Tài khoản Claude API đã hết tiền nạp (Claude Console → Billing).');
      if (/web search/i.test(msg)) throw new Error('Cần bật Web search trong Claude Console → Settings.');
      throw new Error(msg);
    }
    throw new Error('Claude từ chối danh sách trang chính thức');
  };
  for (let step = 0; step < 5; step++) {
    const msgs = blocks.length
      ? [{ role: 'user', content: user }, { role: 'assistant', content: blocks }]
      : [{ role: 'user', content: user }];
    const d = await call(msgs);
    blocks.push(...(d.content || []));
    if (d.stop_reason !== 'pause_turn') break;
  }
  const textOf = () => blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!/```/.test(textOf())) {
    const d = await call(
      [
        { role: 'user', content: user },
        { role: 'assistant', content: blocks },
        { role: 'user', content: 'Bạn đã tra đủ. Viết NGAY kịch bản trong một khối ``` theo đúng định dạng, không tìm thêm.' },
      ],
      { tool_choice: { type: 'none' } }
    );
    blocks.push(...(d.content || []));
  }
  const text = textOf();
  const m = text.match(/```[a-z]*\n?([\s\S]*?)```/);
  const script = (m ? m[1] : text).trim();
  const sources = [];
  for (const b of blocks) {
    if (b.type === 'text') {
      for (const c of b.citations || []) {
        if (c.url && !sources.includes(c.url)) sources.push(c.url);
      }
    }
  }
  return { script, sources };
}

const supadata = (p) => fetch(`https://api.supadata.ai/v1/transcript${p}`, { headers: { 'x-api-key': env.SUPADATA_KEY } });
function loiSupadata(ma, d) {
  if (ma === 404) return 'Không tìm thấy video (riêng tư hoặc đã xoá).';
  if (ma === 403) return 'Video bị giới hạn, cần đăng nhập mới xem được.';
  if (ma === 206) return 'Video này không có lời nói để lấy.';
  if (ma === 401) return 'Khoá Supadata sai.';
  if (ma === 402 || ma === 429) return 'Hết lượt lấy lời miễn phí tháng này, hoặc bấm quá nhanh (Supadata).';
  const m = d && (d.message || d.details || (d.error && d.error.message) || d.error);
  return 'Không lấy được lời video này' + (m ? `: ${(typeof m === 'string' ? m : JSON.stringify(m)).slice(0, 200)}` : ` (lỗi ${ma}).`);
}
function gonLoi(c) {
  const text = (Array.isArray(c) ? c.map((x) => x.text).join(' ') : String(c || '')).replace(/\s+/g, ' ').trim();
  if (text.length < 20) throw new Error('Video này gần như không có lời nói.');
  return { text: text.slice(0, 60000) };
}

// ---------- PHIM HAY ----------
const PH_POSES = ['bình thường', 'vẫy tay', 'chỉ tay', 'tức giận', 'lo lắng', 'ngạc nhiên', 'cười', 'điện thoại', 'suy nghĩ'];
const PH_MOTIONS = ['nhẹ nhàng', 'gật đầu', 'lắc đầu', 'nghiêng đầu', 'giật mình', 'nhún vai', 'cúi đầu', 'nhấn mạnh'];
const PH_SCENES = [
  'Sân bay B7', 'Sân nhà', 'Phòng khách', 'Bếp nhà', 'Phòng ngủ', 'Băng chuyền hành lý', 'Máy bay', 'Đại học', 'Lớp học',
  'Thư viện', 'Ký túc xá', 'Văn phòng du học', 'Căng tin', 'Chợ đêm', 'Nhà hàng', 'Bếp nhà hàng', 'Cửa hàng tiện lợi', 'Tàu điện',
  'Đường phố', 'Bệnh viện', 'Ngân hàng', 'Công viên', 'Đón taxi', 'Lễ tốt nghiệp', 'Chợ Tết',
];
const PH_BRAND = '';

function phRaw(subPath) {
  return fetch(`https://raw.githubusercontent.com/kenhgt247/Phim-hay/${env.PH_REF || 'main'}/phim3/${subPath}`);
}
function phSlug(name) {
  return String(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'nhan_vat';
}

let PH_CACHE = null;
async function phCatalog() {
  let base;
  if (PH_CACHE && Date.now() - PH_CACHE.t < 300000) {
    base = PH_CACHE.base;
  } else {
    try {
      const r = await phRaw('nhan_vat.json');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      base = await r.json();
      PH_CACHE = { t: Date.now(), base };
    } catch {
      base = {
        giong: [
          { vieneu: 'Quốc Tuấn', piper: 'vi_VN-vais1000-medium' },
          { vieneu: 'Mai Anh', piper: 'vi_VN-25hours_single-low' },
        ],
        nhan_vat: [
          { ten: 'Nam', anh: 'nam.png', giong: 'Quốc Tuấn', nguoi_ke: true, di_bo: true },
          { ten: 'Mẹ', anh: 'me.png', giong: 'Mai Anh' },
        ],
      };
    }
  }
  const voices = base.giong.map((g) => g.vieneu);
  const seen = new Set();
  const items = [];
  const vIndex = (g) =>
    typeof g === 'string'
      ? Math.max(0, voices.findIndex((v) => v.toLowerCase() === g.toLowerCase()))
      : Math.min(Math.max(+g || 0, 0), Math.max(0, voices.length - 1));
  for (const nv of base.nhan_vat) items.push({ ...nv, tu_them: false });
  for (const nv of mem.phUserList) {
    if (nv && nv.ten && nv.anh && Array.isArray(nv.mieng) && nv.mieng.length === 9) {
      items.push({ ...nv, tu_them: true });
    }
  }
  const list = items
    .filter((nv) => !seen.has(nv.ten) && seen.add(nv.ten))
    .map((nv) => ({ ...nv, giong: vIndex(nv.giong) }));
  return { base, list, voices };
}

// ---------- Video job status & listing (GitHub or local stub) ----------
const GIU_NGAY = 2;
async function dsPhim(req, dau, mon) {
  if (!hasGitHub()) {
    return { items: [], an: 0 };
  }
  const het = req.query.het === '1';
  const han = Date.now() - GIU_NGAY * 864e5;
  const items = [];
  let an = 0;
  for (let trang = 1; trang <= (het ? 5 : 1); trang++) {
    const rels = (await ghJson(`/releases?per_page=100&page=${trang}`)) || [];
    for (const r of rels) {
      if (!r.tag_name.startsWith(dau)) continue;
      let info = {};
      try { info = JSON.parse(r.body || '{}'); } catch { /* ignore */ }
      if (!info.ok) continue;
      const at = r.published_at || r.created_at;
      if (!het && Date.parse(at) < han) { an++; continue; }
      items.push({ id: r.tag_name.slice(dau.length), title: info.title, seconds: info.seconds, at, script: info.script || '', ...mon(info) });
    }
    if (rels.length < 100) break;
  }
  items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { items, an };
}

async function getJobStatus(id, loai = 'job', wf = WF) {
  if (!hasGitHub()) {
    const local = mem.jobs.get(`${loai}-${id}`);
    if (local) {
      return {
        state: 'loi',
        error: 'Bản chạy thử trên AI Studio không có máy dựng video GitHub Actions (cần biến môi trường GH_TOKEN và REPO). Bạn vẫn có thể soạn kịch bản, sửa từng cảnh và xem trước trực tiếp trên trình duyệt.',
      };
    }
    return { state: 'cho' };
  }
  const rel = await ghJson(`/releases/tags/${loai}-${id}`);
  if (rel) {
    let info = {};
    try { info = JSON.parse(rel.body || '{}'); } catch { info = {}; }
    const mp4 = (rel.assets || []).find((a) => a.name.endsWith('.mp4'));
    if (info.ok && mp4) return { state: 'xong', info, name: mp4.name };
    return { state: 'loi', error: info.error || 'Máy dựng báo lỗi.' };
  }
  const runs = await ghJson(`/actions/workflows/${wf}/runs?per_page=20`);
  const run = ((runs && runs.workflow_runs) || []).find((r) => (r.display_title || '') === `${loai} ${id}`);
  if (!run) return { state: 'cho' };
  if (run.status === 'completed' && run.conclusion !== 'success') {
    const js = await ghJson(`/actions/runs/${run.id}/jobs`);
    if (js && js.jobs && js.jobs.length && js.jobs.every((j) => j.conclusion === 'failure' && !(j.steps || []).length)) {
      return {
        state: 'loi',
        error: 'GitHub chưa cho máy dựng chạy, thường do thẻ thanh toán bị từ chối. Kịch bản của anh không sai. Mở mục Billing trên GitHub để xử lý rồi dựng lại.',
        url: 'https://github.com/settings/billing',
      };
    }
    return {
      state: 'loi',
      error:
        run.conclusion === 'startup_failure' || (run.conclusion === 'failure' && !run.run_started_at)
          ? 'GitHub Actions không chạy được (kho riêng tư cần thanh toán, hãy đặt kho ở chế độ Public).'
          : 'Máy dựng gặp lỗi. Mở mục Actions trên GitHub để xem chi tiết.',
      url: run.html_url,
    };
  }
  return { state: run.status === 'queued' ? 'cho' : 'dang', url: run.html_url, since: run.run_started_at || run.created_at };
}

async function videoProxy(req, res, id, dl, loai = 'job') {
  if (!hasGitHub()) return res.status(404).send('Chưa có video');
  const rel = await ghJson(`/releases/tags/${loai}-${id}`);
  const ngang = String(dl).startsWith('ngang');
  const la169 = (a) => a.name.endsWith('_ngang_16x9.mp4');
  const asset =
    rel &&
    (rel.assets || []).find((a) =>
      dl === 'bia_ngang'
        ? a.name === 'bia_ngang.jpg'
        : dl === 'bia'
          ? a.name.endsWith('.jpg')
          : a.name.endsWith('.mp4') && la169(a) === ngang
    );
  if (!asset) return res.status(404).send('Chưa có video');
  const r = await gh(`/releases/assets/${asset.id}`, { headers: { accept: 'application/octet-stream' }, redirect: 'manual' });
  const loc = r.headers.get('location');
  const range = req.headers.range;
  const src = loc ? await fetch(loc, { headers: range ? { range } : {} }) : r;
  res.setHeader('content-type', String(dl).startsWith('bia') ? 'image/jpeg' : 'video/mp4');
  res.setHeader('accept-ranges', 'bytes');
  res.setHeader('cache-control', 'private, max-age=86400');
  for (const k of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const v = src.headers.get(k);
    if (v) res.setHeader(k, v);
  }
  if (dl === '1' || dl === 'ngang_tai') {
    res.setHeader('content-disposition', `attachment; filename="${asset.name.replace(/[^A-Za-z0-9_.-]/g, '_')}"`);
  }
  res.status(src.status === 206 ? 206 : 200);
  const buf = Buffer.from(await src.arrayBuffer());
  return res.send(buf);
}

async function dispatchJob(loai, wf, id, jobPayload) {
  if (!hasGitHub()) {
    mem.jobs.set(`${loai}-${id}`, { id, loai, at: new Date().toISOString(), job: jobPayload });
    return { ok: true, id, simulated: true };
  }
  const r = await gh(`/actions/workflows/${wf}/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref: 'main', inputs: { job_id: id, job: JSON.stringify(jobPayload) } }),
  });
  if (!r.ok) {
    throw new Error(`GitHub không nhận lệnh dựng (${r.status}): ${(await r.text()).slice(0, 200)}`);
  }
  return { ok: true, id };
}

async function deleteRelease(loai, id) {
  const safeId = String(id || '').replace(/[^a-z0-9]/g, '');
  if (!safeId) return;
  mem.jobs.delete(`${loai}-${safeId}`);
  if (!hasGitHub()) return;
  const rel = await ghJson(`/releases/tags/${loai}-${safeId}`);
  if (rel) {
    await gh(`/releases/${rel.id}`, { method: 'DELETE' });
    await gh(`/git/refs/tags/${loai}-${safeId}`, { method: 'DELETE' });
  }
}

// ---------- Express app ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb' }));

// HTML pages
const htmlHandler = (html) => (_req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.send(injectChrome(html));
};

app.get(['/', '/index.html'], htmlHandler(PAGE));
app.get(['/thu-vien', '/thu-vien/'], async (_req, res) => {
  let tvHtml = '';
  try {
    tvHtml = await readUtf8('web/src/thu_vien.html');
  } catch {
    tvHtml = `<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Thư viện</title>
<style>body{margin:0;background:#f6eee0;color:#17130f;font:500 16px/1.5 system-ui,sans-serif;padding:20px}main{max-width:760px;margin:0 auto;background:#fffaf1;border:1px solid #e2d5c0;border-radius:18px;padding:22px}h1{margin:0 0 8px;font-size:22px}p{margin:0;color:#62584e}code{background:#efe3ce;padding:2px 6px;border-radius:6px}</style>
<body><main><h1>Thư viện</h1><p>Tệp <code>web/src/thu_vien.html</code> chưa có trong dự án. Khi bạn đồng bộ thêm tệp đó từ kho gốc, trang này sẽ tự động hiển thị.</p></main></body></html>`;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.send(injectChungOnly(tvHtml));
});
app.get(['/phim-hay', '/phim-hay/'], htmlHandler(PH_PAGE));
app.get(['/anime', '/anime/'], htmlHandler(AM_HTML));
app.get(['/kich-tinh', '/kich-tinh/'], htmlHandler(KT_HTML));
app.get(['/ke-chuyen/mot-nguoi', '/ke-chuyen/mot-nguoi/'], htmlHandler(KT_HTML.replace('<style>', '<script>window.DH=1</script><style>')));
app.get(['/ke-chuyen', '/ke-chuyen/'], htmlHandler(KC_PAGE));

// PWA icons & manifest
app.get(['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/icon-180.png', '/icon-512.png', '/favicon.ico'], (req, res) => {
  const size = req.path === '/icon-512.png' ? 512 : 180;
  return sendLocalFile(res, `engine/assets/app_icon_${size}.png`, 'image/png', 'public, max-age=86400');
});

app.get('/manifest.webmanifest', (_req, res) => {
  res.setHeader('content-type', 'application/manifest+json');
  res.setHeader('cache-control', 'public, max-age=3600');
  res.send(
    JSON.stringify({
      name: 'HD Vẽ Tay – Du Học Hải Dương',
      short_name: 'Vẽ Tay',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#f7f3e9',
      theme_color: '#2046aa',
      lang: 'vi',
      icons: [
        { src: '/icon-180.png', sizes: '180x180', type: 'image/png' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
    })
  );
});

// Login
app.post('/api/login', (req, res) => {
  if (!env.APP_PASSWORD) {
    return res.json({ ok: true });
  }
  const pw = String((req.body && req.body.pw) ?? '');
  const gotHash = Buffer.from(sha256(`${pw}|hdvetay`));
  const expectedHash = Buffer.from(sha256(`${env.APP_PASSWORD}|hdvetay`));
  if (!crypto.timingSafeEqual(gotHash, expectedHash)) {
    return res.status(401).json({ error: 'Sai mật khẩu' });
  }
  const v = expectedHash.toString('utf8');
  const isHttps =
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ||
    /^https:\/\//i.test(req.headers.origin || req.headers.referer || '');
  const cookieFlags = isHttps
    ? 'Path=/; Max-Age=31536000; HttpOnly; SameSite=None; Secure; Partitioned'
    : 'Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax';
  res.setHeader('set-cookie', `hdvt=${v}; ${cookieFlags}`);
  return res.json({ ok: true });
});

// Auth gate (open when APP_PASSWORD is unset)
app.use((req, res, next) => {
  if (isAuthed(req)) return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/img/')) {
    return res.status(401).json({ error: 'Cần đăng nhập' });
  }
  return res.status(404).send('Không tìm thấy');
});

// ---------- PHIM HAY ----------
app.get('/api/ph/catalog', async (_req, res) => {
  const { base, list, voices } = await phCatalog();
  const teller = Math.max(0, list.findIndex((nv) => nv.nguoi_ke));
  res.json({
    actor: list.map((nv) => nv.ten),
    voices,
    piper: base.giong.map((g) => g.piper),
    default_cast: list.map((nv) => nv.giong),
    added: list.filter((nv) => nv.tu_them).map((nv) => nv.ten),
    teller,
    walker: list.map((nv) => !!nv.di_bo),
    pose: PH_POSES,
    motion: PH_MOTIONS,
    scene: PH_SCENES,
    brand: PH_BRAND,
  });
});

app.get('/ph/nv/:idx.png', async (req, res) => {
  if (!/^\d{1,3}$/.test(req.params.idx)) return res.status(404).send('Không có');
  const { list } = await phCatalog();
  const nv = list[+req.params.idx];
  if (!nv) return res.status(404).send('Không có');
  if (nv.tu_them && mem.phUserImages.has(nv.anh)) {
    res.setHeader('content-type', 'image/png');
    return res.send(mem.phUserImages.get(nv.anh));
  }
  try {
    const r = await phRaw(`assets/${nv.anh}`);
    if (!r.ok) return res.status(404).send('Không có');
    res.setHeader('content-type', 'image/png');
    res.setHeader('cache-control', 'private, max-age=600');
    return res.send(Buffer.from(await r.arrayBuffer()));
  } catch {
    return res.status(404).send('Không có');
  }
});

app.get('/ph/canh/:idx.jpg', async (req, res) => {
  const n = Number(req.params.idx);
  if (!/^\d{1,2}$/.test(req.params.idx) || n >= PH_SCENES.length) return res.status(404).send('Không có');
  try {
    const r = await phRaw(`assets/canh/${n}.jpg`);
    if (!r.ok) return res.status(404).send('Không có');
    res.setHeader('content-type', 'image/jpeg');
    res.setHeader('cache-control', 'private, max-age=604800');
    return res.send(Buffer.from(await r.arrayBuffer()));
  } catch {
    return res.status(404).send('Không có');
  }
});

app.get('/ph/mau.txt', async (_req, res) => {
  try {
    const r = await phRaw('MAU.txt');
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('cache-control', 'private, max-age=300');
    return res.send(r.ok ? await r.text() : '');
  } catch {
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    return res.send('');
  }
});

app.post('/api/ph/tao', async (req, res) => {
  try {
    const d = req.body || {};
    const script = String(d.script || '');
    if (script.trim().length < 10) return res.status(400).json({ error: 'Kịch bản quá ngắn.' });
    if (script.length > 45000) return res.status(400).json({ error: 'Kịch bản quá dài.' });
    const giong = {};
    for (const [k, v] of Object.entries(d.giong || {}).slice(0, 60)) giong[String(k).slice(0, 30)] = String(v).slice(0, 40);
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const jobObj = {
      id,
      script,
      voice: d.voice === 'piper' ? 'piper' : 'vieneu',
      khung: ['doc', 'ngang', 'ca_hai'].includes(d.khung) ? d.khung : 'doc',
      hd: d.hd !== false,
      music: ['tắt', 'ấm áp', 'căng thẳng', 'bí ẩn', 'buồn'].includes(d.music) ? d.music : 'ấm áp',
      intro: !!d.intro,
      subs: d.subs !== false,
      kenh: String(d.kenh ?? '').slice(0, 60),
      giong,
    };
    const jobStr = JSON.stringify(jobObj);
    if (jobStr.length > 60000) return res.status(400).json({ error: 'Kịch bản quá dài.' });
    if (!hasGitHub()) {
      mem.jobs.set(`ph-${id}`, { id, loai: 'ph', title: parseTitle(script, id), at: new Date().toISOString() });
      return res.json({ ok: true, id, simulated: true });
    }
    const r = await gh(`/actions/workflows/${PH_WF}/dispatches`, {
      method: 'POST',
      body: JSON.stringify({ ref: 'main', inputs: { job_id: id, job: jobStr, ph_ref: env.PH_REF || 'main' } }),
    });
    if (!r.ok) return res.status(502).json({ error: `GitHub không nhận lệnh dựng (${r.status}): ${(await r.text()).slice(0, 200)}` });
    return res.json({ ok: true, id });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
});

app.get('/api/ph/trangthai/:id', async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(400).json({ error: 'Mã không hợp lệ' });
  res.json(await getJobStatus(req.params.id, 'ph', PH_WF));
});
app.get(['/ph/v/:id', '/ph/v/:id/:mode'], async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(404).send('Không có');
  const mode = req.params.mode || '';
  if (mode && !['tai', 'ngang', 'ngang_tai'].includes(mode)) return res.status(404).send('Không có');
  return videoProxy(req, res, req.params.id, mode === 'tai' ? '1' : mode, 'ph');
});
app.get('/api/ph/ds', async (req, res) => res.json(await dsPhim(req, 'ph-', (i) => ({ ngang: !!i.file_ngang, khung: i.khung }))));
app.post('/api/ph/xoa', async (req, res) => {
  await deleteRelease('ph', req.body && req.body.id);
  res.json({ ok: true });
});

app.post('/api/ph/them-nv', async (req, res) => {
  const d = req.body || {};
  const ten = String(d.ten || '').split(/\s+/).join(' ').trim();
  if (!/^[\p{L}\p{N} ]{1,20}$/u.test(ten)) return res.status(400).json({ error: 'Tên nhân vật 1–20 chữ, không dùng ký hiệu.' });
  const { base, voices } = await phCatalog();
  const taken = base.nhan_vat.flatMap((nv) => [nv.ten, ...(nv.goi_khac || [])]).map((n) => n.toLowerCase());
  if (taken.includes(ten.toLowerCase())) return res.status(400).json({ error: 'Tên này trùng nhân vật có sẵn.' });
  if (!voices.includes(d.giong)) return res.status(400).json({ error: 'Chọn giọng cho nhân vật.' });
  const pts = (v, n) =>
    Array.isArray(v) && v.length === n && v.every((q) => Array.isArray(q) && q.length === 2 && q.every((x) => typeof x === 'number' && x >= 0 && x <= 1))
      ? v.map((q) => [Math.round(q[0] * 418), Math.round(q[1] * 418)])
      : null;
  const mieng = pts(d.mieng, 9);
  const mat = pts(d.mat, 2);
  if (!mieng || !mat) return res.status(400).json({ error: 'Chưa bấm đủ điểm miệng và mắt.' });
  const b64 = String(d.anh || '').split(',').pop();
  if (!/^[A-Za-z0-9+/=]+$/.test(b64) || b64.length < 1000 || b64.length > 9_000_000) {
    return res.status(400).json({ error: 'Ảnh không hợp lệ hoặc quá lớn.' });
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    return res.status(400).json({ error: 'Ảnh phải gửi dạng PNG.' });
  }
  const file = `${phSlug(ten)}.png`;
  mem.phUserImages.set(file, buf);
  const gap = Math.abs(mat[1][0] - mat[0][0]);
  const entry = {
    ten,
    anh: file,
    giong: d.giong,
    mieng,
    mat: { 0: { diem: mat, co: [Math.max(6, Math.round(gap * 0.22)), Math.max(4, Math.round(gap * 0.14))] } },
  };
  mem.phUserList = [...mem.phUserList.filter((nv) => nv.ten !== ten), entry];
  return res.json({ ok: true });
});

app.post('/api/ph/xoa-nv', (req, res) => {
  if (!checkOrigin(req, res)) return;
  const ten = String((req.body && req.body.ten) || '');
  const keep = mem.phUserList.filter((nv) => nv.ten !== ten);
  if (keep.length === mem.phUserList.length) return res.status(400).json({ error: 'Chỉ xóa được nhân vật anh tự thêm.' });
  mem.phUserList = keep;
  return res.json({ ok: true });
});

// ---------- PHIM ANIME ----------
app.get('/am/all.js', (_req, res) =>
  sendLocalBundle(res, 'am', AM_SCRIPT_FILES.map((n) => `anime/${n}.js`))
);
app.get('/am/nv/:id/:pose.png', (req, res) => {
  if (!/^[a-z0-9_]{1,40}$/.test(req.params.id) || !/^[a-z0-9_]{1,24}$/.test(req.params.pose)) return res.status(404).send('Không có');
  return sendLocalFile(res, `anime/nv/${req.params.id}/${req.params.pose}.png`, 'image/png', 'private, max-age=86400, stale-while-revalidate=604800');
});
app.get('/am/canh/:file', (req, res) => {
  const m = String(req.params.file || '').match(/^([a-z0-9_]{1,40})\.(jpg|png|webp)$/);
  if (!m) return res.status(404).send('Không có');
  const mime = m[2] === 'png' ? 'image/png' : m[2] === 'webp' ? 'image/webp' : 'image/jpeg';
  return sendLocalFile(res, `anime/canh/${m[1]}.${m[2]}`, mime, 'private, max-age=86400, stale-while-revalidate=604800');
});
app.get('/am/:name.js', (req, res) => {
  if (!/^[a-z0-9_]+$/.test(req.params.name)) return res.status(404).send('Không có');
  return sendLocalFile(res, `anime/${req.params.name}.js`, 'text/javascript; charset=utf-8', 'private, max-age=3600, stale-while-revalidate=86400');
});
app.get('/am/mau/:name.txt', (req, res) => {
  if (!/^[a-z_]+$/.test(req.params.name)) return res.status(404).send('Không có');
  return sendLocalFile(res, `anime/mau/${req.params.name}.txt`, 'text/plain; charset=utf-8', 'private, max-age=300');
});
app.post('/api/am/tao', async (req, res) => {
  try {
    const d = req.body || {};
    const script = String(d.script || '');
    if (script.trim().length < 20) return res.status(400).json({ error: 'Kịch bản quá ngắn.' });
    if (script.length > 40000 || script.split(/^VẼ (?:ĐỒ|CẢNH|NGƯỜI)/m)[0].length > 16000) {
      return res.status(400).json({ error: 'Kịch bản quá dài. Kiểu này dựng tối đa khoảng 8 phút, hãy chia thành nhiều phần.' });
    }
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const out = await dispatchJob('am', AM_WF, id, {
      id,
      script,
      che: ['ke', 'duhoc', 'cotich'].includes(d.che) ? d.che : 'ke',
      nhac: String(d.nhac || '').replace(/[^a-z0-9_]/g, '').slice(0, 50),
      nhac_vol: 50,
      giong_ke: String(d.giong_ke || '').slice(0, 30),
    });
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }
});
app.post('/api/am/xemthu', async (req, res) => {
  try {
    const d = req.body || {};
    const script = String(d.script || '');
    if (script.trim().length < 20 || script.length > 40000) return res.status(400).json({ error: 'Kịch bản quá ngắn hoặc quá dài.' });
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const out = await dispatchJob('axt', 'xem-thu.yml', id, {
      script,
      che: ['ke', 'duhoc', 'cotich'].includes(d.che) ? d.che : 'ke',
    });
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }
});
app.get('/api/am/xemthu/:id', async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(400).json({ error: 'Mã không hợp lệ' });
  if (!hasGitHub()) {
    return res.json({ state: 'loi', error: 'Bản chạy thử trên AI Studio không có máy chủ vẽ 3D từ xa. Hãy mở trên thiết bị hỗ trợ vẽ trực tiếp trong trình duyệt.' });
  }
  const rel = await ghJson(`/releases/tags/axt-${req.params.id}`);
  if (!rel) return res.json(await getJobStatus(req.params.id, 'axt', 'xem-thu.yml'));
  let info = {};
  try { info = JSON.parse(rel.body || '{}'); } catch { /* ignore */ }
  return res.json(info.ok ? { state: 'xong', info } : { state: 'loi', error: info.error || 'Máy chủ chưa vẽ được.' });
});
app.get('/am/x/:id', async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(404).send('Không có');
  return videoProxy(req, res, req.params.id, 'bia', 'axt');
});
app.post('/api/am/ve', (_req, res) => {
  return res.status(503).json({ error: 'Chưa bật máy tự vẽ (Workers AI chỉ có trên Cloudflare Workers).' });
});
app.get('/api/am/trangthai/:id', async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(400).json({ error: 'Mã không hợp lệ' });
  res.json(await getJobStatus(req.params.id, 'am', AM_WF));
});
app.get(['/am/v/:id', '/am/v/:id/:mode'], async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(404).send('Không có');
  const mode = req.params.mode || '';
  if (mode && !['tai', 'bia'].includes(mode)) return res.status(404).send('Không có');
  return videoProxy(req, res, req.params.id, mode === 'tai' ? '1' : mode, 'am');
});
app.get('/api/am/ds', async (req, res) =>
  res.json(await dsPhim(req, 'am-', (i) => ({ che: i.che, bai: i.bai || '', doc_chua_ro: i.doc_chua_ro || [], cau_mat_tieng: i.cau_mat_tieng || [], chua_kiem_giong: !!i.chua_kiem_giong })))
);
app.post('/api/am/xoa', async (req, res) => {
  await deleteRelease('am', req.body && req.body.id);
  res.json({ ok: true });
});

// ---------- PHIM KỊCH TÍNH ----------
app.get('/kt/all.js', (_req, res) => sendLocalBundle(res, 'kt', KT_SCRIPT_FILES));
app.get('/kt/:name.js', (req, res) => {
  if (!['nhan_vat', 'kho', 'do_vat', 'ghep', 'may'].includes(req.params.name)) return res.status(404).send('Không có');
  return sendLocalFile(res, `tong_tai/${req.params.name}.js`, 'text/javascript; charset=utf-8', 'private, max-age=3600, stale-while-revalidate=86400');
});
app.get('/kt/mau.txt', (_req, res) => sendLocalFile(res, 'tong_tai/phim/trong_sinh_thu.txt', 'text/plain; charset=utf-8', 'private, max-age=60'));
app.get('/kt/mau_ke.txt', (_req, res) => sendLocalFile(res, 'tong_tai/phim/hon_le_mot_nguoi_ke.txt', 'text/plain; charset=utf-8', 'private, max-age=60'));
app.get('/kt/mau_du_hoc.txt', (_req, res) => sendLocalFile(res, 'tong_tai/phim/du_hoc_mot_nguoi_ke.txt', 'text/plain; charset=utf-8', 'private, max-age=60'));

app.get('/kt/nen/cu/:file', (req, res) => {
  if (!/^[a-z0-9_]+\.jpg$/.test(req.params.file)) return res.status(404).send('Không có');
  if (mem.kcNenImages.has(req.params.file)) {
    res.setHeader('content-type', 'image/jpeg');
    return res.send(mem.kcNenImages.get(req.params.file));
  }
  return sendLocalFile(res, `ke_chuyen/nen/${req.params.file}`, 'image/jpeg', 'private, max-age=604800');
});
app.get('/kt/nen/:file', (req, res) => {
  if (!/^[a-z0-9_]+\.jpg$/.test(req.params.file)) return res.status(404).send('Không có');
  if (mem.ktNenImages.has(req.params.file)) {
    res.setHeader('content-type', 'image/jpeg');
    return res.send(mem.ktNenImages.get(req.params.file));
  }
  return sendLocalFile(res, `tong_tai/nen/${req.params.file}`, 'image/jpeg', 'private, max-age=604800');
});

app.get('/api/kt/nen', async (_req, res) => {
  const entries = await listDirSafe('tong_tai/nen');
  const coSet = new Set(entries.filter((e) => e.isFile() && /\.jpg$/.test(e.name)).map((e) => e.name.slice(0, -4)));
  for (const k of mem.ktNenImages.keys()) coSet.add(k.replace(/\.jpg$/, ''));
  res.json({ co: [...coSet].sort(), them: mem.ktNenThem });
});

app.post('/api/kt/nen', (req, res) => {
  if (!checkOrigin(req, res)) return;
  const b = req.body || {};
  const id = String(b.id || '');
  if (!/^[a-z0-9_]{2,40}$/.test(id)) return res.status(400).json({ error: 'Mã bối cảnh không hợp lệ.' });
  const b64 = String(b.b64 || '').replace(/^data:image\/jpeg;base64,/, '');
  if (b64.length < 2000 || b64.length > 9e6 || !/^\/9j\//.test(b64)) {
    return res.status(400).json({ error: 'Ảnh không đúng dạng JPG hoặc quá nặng.' });
  }
  if (b.moi) {
    const ten = String(b.moi.ten || '').trim().slice(0, 60);
    const tu = String(b.moi.k || '').trim().slice(0, 200);
    const amb = String(b.moi.amb || 'phong').replace(/[^a-z]/g, '').slice(0, 20) || 'phong';
    if (ten.length < 2) return res.status(400).json({ error: 'Tên bối cảnh quá ngắn.' });
    mem.ktNenThem = [...mem.ktNenThem.filter((x) => x.id !== id), { id, ten, k: tu, amb }];
  }
  mem.ktNenImages.set(`${id}.jpg`, Buffer.from(b64, 'base64'));
  return res.json({ ok: true, id });
});

app.post('/api/kt/nen-xoa', (req, res) => {
  if (!checkOrigin(req, res)) return;
  const id = String((req.body && req.body.id) || '');
  if (!/^[a-z0-9_]{2,40}$/.test(id) || !mem.ktNenThem.some((x) => x.id === id)) {
    return res.status(400).json({ error: 'Chỉ xoá được bối cảnh tự thêm.' });
  }
  mem.ktNenThem = mem.ktNenThem.filter((x) => x.id !== id);
  mem.ktNenImages.delete(`${id}.jpg`);
  return res.json({ ok: true });
});

app.post('/api/kt/tao', async (req, res) => {
  try {
    const d = req.body || {};
    const script = String(d.script || '');
    if (script.trim().length < 20) return res.status(400).json({ error: 'Kịch bản quá ngắn.' });
    if (script.length > 45000) return res.status(400).json({ error: 'Kịch bản quá dài (tối đa khoảng 20 phút). Hãy chia thành nhiều tập.' });
    const id = (d.che === 'duhoc' ? 'dh' : '') + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const out = await dispatchJob('kt', KT_WF, id, {
      id,
      script,
      khung: ['doc', 'ngang'].includes(d.khung) ? d.khung : 'ca',
      nhac: String(d.nhac || 'tram_lang').replace(/[^a-z0-9_]/g, '').slice(0, 50),
      nhac_vol: 50,
    });
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }
});
app.get('/api/kt/trangthai/:id', async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(400).json({ error: 'Mã không hợp lệ' });
  res.json(await getJobStatus(req.params.id, 'kt', KT_WF));
});
app.get(['/kt/v/:id', '/kt/v/:id/:mode'], async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(404).send('Không có');
  const mode = req.params.mode || '';
  if (mode && !['tai', 'bia', 'bia_ngang', 'ngang', 'ngang_tai'].includes(mode)) return res.status(404).send('Không có');
  return videoProxy(req, res, req.params.id, mode === 'tai' ? '1' : mode, 'kt');
});
app.get('/api/kt/ds', async (req, res) =>
  res.json(
    await dsPhim(req, 'kt-', (i) => ({
      file_ngang: i.file_ngang,
      co_doc: i.co_doc,
      bai: i.bai || '',
      doc_chua_ro: i.doc_chua_ro || [],
      cau_mat_tieng: i.cau_mat_tieng || [],
      chua_kiem_giong: !!i.chua_kiem_giong,
    }))
  )
);
app.post('/api/kt/xoa', async (req, res) => {
  await deleteRelease('kt', req.body && req.body.id);
  res.json({ ok: true });
});

// ---------- KỂ CHUYỆN ----------
const KC_FILES = {
  '/kc/may_dien.js': ['ke_chuyen/may_dien.js', 'text/javascript; charset=utf-8', 300],
  '/kc/mau.txt': ['ke_chuyen/MAU_HU_RUOC.txt', 'text/plain; charset=utf-8', 300],
  '/kc/mau_yt.txt': ['ke_chuyen/LANG_TAP_1.txt', 'text/plain; charset=utf-8', 300],
  '/kc/mau_chuyen.txt': ['ke_chuyen/PHO_TAP_1.txt', 'text/plain; charset=utf-8', 300],
  '/kc/mau_phim_han.txt': ['ke_chuyen/MAU_PHIM_HAN.txt', 'text/plain; charset=utf-8', 300],
  '/kc/mau_phim.txt': ['ke_chuyen/MAU_PHIM.txt', 'text/plain; charset=utf-8', 300],
  '/kc/cau_lenh_nen.txt': ['ke_chuyen/CAU_LENH_NEN.txt', 'text/plain; charset=utf-8', 300],
  '/kc/tay.ttf': ['engine/assets/PatrickHand-Regular.ttf', 'font/ttf', 604800],
  '/kc/chu.ttf': ['engine/assets/fonts/Montserrat.ttf', 'font/ttf', 604800],
};
for (const [route, [filePath, ct, age]] of Object.entries(KC_FILES)) {
  app.get(route, (_req, res) => sendLocalFile(res, filePath, ct, `private, max-age=${age}`));
}
app.get('/kc/than-:w.otf', (req, res) => {
  if (!['500', '700', '800'].includes(req.params.w)) return res.status(404).send('Không có');
  return sendLocalFile(res, `ke_chuyen/chu/than-${req.params.w}.otf`, 'font/otf', 'private, max-age=604800');
});

app.get('/api/kc/nen', async (_req, res) => {
  const entries = await listDirSafe('ke_chuyen/nen');
  const coSet = new Set(entries.filter((e) => e.isFile() && /\.jpg$/.test(e.name)).map((e) => e.name.slice(0, -4)));
  for (const k of mem.kcNenImages.keys()) coSet.add(k.replace(/\.jpg$/, ''));
  res.json({ co: [...coSet].sort(), them: mem.kcNenThem });
});

app.post('/api/kc/nen', (req, res) => {
  if (!checkOrigin(req, res)) return;
  const b = req.body || {};
  const id = String(b.id || '');
  if (!/^[a-z0-9_]{2,40}$/.test(id)) return res.status(400).json({ error: 'Mã nơi không đúng.' });
  const b64 = String(b.b64 || '').replace(/^data:image\/jpeg;base64,/, '');
  if (b64.length < 2000 || b64.length > 9e6 || !/^\/9j\//.test(b64)) {
    return res.status(400).json({ error: 'Ảnh không đúng dạng JPG hoặc quá nặng.' });
  }
  if (b.moi) {
    const ten = String(b.moi.ten || '').trim().slice(0, 60);
    const tu = String(b.moi.k || '').trim().slice(0, 200);
    const amb = String(b.moi.amb || 'phong').replace(/[^a-z]/g, '').slice(0, 20) || 'phong';
    if (ten.length < 2) return res.status(400).json({ error: 'Tên nơi quá ngắn.' });
    mem.kcNenThem = [...mem.kcNenThem.filter((x) => x.id !== id), { id, ten, k: tu, amb }];
  }
  mem.kcNenImages.set(`${id}.jpg`, Buffer.from(b64, 'base64'));
  return res.json({ ok: true });
});

app.post('/api/kc/nen-xoa', async (req, res) => {
  if (!checkOrigin(req, res)) return;
  const id = String((req.body && req.body.id) || '');
  if (!/^[a-z0-9_]{2,40}$/.test(id)) return res.status(400).json({ error: 'Chỉ xoá được nơi tự thêm.' });
  const inMem = mem.kcNenThem.some((x) => x.id === id);
  if (hasGitHub()) {
    const cu = await ghJson('/contents/ke_chuyen/nen/_them.json');
    const ds = cu ? JSON.parse(Buffer.from(cu.content.replace(/\n/g, ''), 'base64').toString('utf8')) : [];
    if (!ds.some((x) => x.id === id) && !inMem) return res.status(400).json({ error: 'Chỉ xoá được nơi tự thêm.' });
    if (ds.some((x) => x.id === id)) {
      const r = await gh('/contents/ke_chuyen/nen/_them.json', {
        method: 'PUT',
        body: JSON.stringify({
          message: `Nền: xoá ${id}`,
          content: b64utf8(JSON.stringify(ds.filter((x) => x.id !== id), null, 1)),
          sha: cu.sha,
        }),
      });
      if (!r.ok) return res.status(502).json({ error: `Không xoá được: ${r.status}` });
      const anh = await ghJson(`/contents/ke_chuyen/nen/${id}.jpg`);
      if (anh) {
        await gh(`/contents/ke_chuyen/nen/${id}.jpg`, {
          method: 'DELETE',
          body: JSON.stringify({ message: `Nền: xoá ảnh ${id}`, sha: anh.sha }),
        });
      }
    }
  } else if (!inMem) {
    return res.status(400).json({ error: 'Chỉ xoá được nơi tự thêm.' });
  }
  mem.kcNenThem = mem.kcNenThem.filter((x) => x.id !== id);
  mem.kcNenImages.delete(`${id}.jpg`);
  return res.json({ ok: true });
});

app.get('/kc/nen/:file', (req, res) => {
  if (!/^[a-z0-9_]+\.jpg$/.test(req.params.file)) return res.status(404).send('Không có');
  if (mem.kcNenImages.has(req.params.file)) {
    res.setHeader('content-type', 'image/jpeg');
    return res.send(mem.kcNenImages.get(req.params.file));
  }
  return sendLocalFile(res, `ke_chuyen/nen/${req.params.file}`, 'image/jpeg', 'private, max-age=600');
});

app.post('/api/kc/tao', async (req, res) => {
  try {
    const { script, nhac, nhac_vol, kenh, ghichu, bia, che, khung } = req.body || {};
    if (!script || script.trim().length < 20) return res.status(400).json({ error: 'Kịch bản quá ngắn.' });
    if (script.length > 45000) return res.status(400).json({ error: 'Kịch bản quá dài (tối đa khoảng 20 phút).' });
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const out = await dispatchJob('kc', KC_WF, id, {
      id,
      script,
      nhac: String(nhac || '').replace(/[^a-z0-9_]/g, '').slice(0, 50),
      nhac_vol: Math.max(0, Math.min(100, Number(nhac_vol ?? 50) || 0)),
      kenh: String(kenh ?? '').slice(0, 60),
      ghichu: String(ghichu ?? '').slice(0, 80),
      che: ['yt', 'doi', 'sankhau', 'phim'].includes(che) ? che : 'duhoc',
      khung: ['doc', 'ngang', 'ca_hai'].includes(khung) ? khung : 'ca_hai',
      bia: bia ? { k: Number(bia.k) || 0, d1: String(bia.d1 ?? '').slice(0, 60), d2: String(bia.d2 ?? '').slice(0, 60) } : undefined,
    });
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }
});
app.get('/api/kc/trangthai/:id', async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(400).json({ error: 'Mã không hợp lệ' });
  res.json(await getJobStatus(req.params.id, 'kc', KC_WF));
});
app.get(['/kc/v/:id', '/kc/v/:id/:mode'], async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(404).send('Không có');
  const mode = req.params.mode || '';
  if (mode && !['tai', 'bia', 'ngang', 'ngang_tai'].includes(mode)) return res.status(404).send('Không có');
  return videoProxy(req, res, req.params.id, mode === 'tai' ? '1' : mode, 'kc');
});
app.get('/api/kc/ds', async (req, res) =>
  res.json(await dsPhim(req, 'kc-', (i) => ({ ngang: !!i.file_ngang, khung: i.khung || (i.file_ngang ? 'ca_hai' : 'doc'), che: i.che || 'duhoc', chuong: i.chuong || [] })))
);
app.post('/api/kc/xoa', async (req, res) => {
  await deleteRelease('kc', req.body && req.body.id);
  res.json({ ok: true });
});

// ---------- VẼ TAY (KHO HÌNH, TRƯỜNG, NHẠC, TỪ ĐIỂN, GIỌNG) ----------
app.get('/api/kho', async (_req, res) => {
  res.json({ ...(await getKhoData()), ai: Boolean(env.CLAUDE_KEY), link: Boolean(env.SUPADATA_KEY) });
});

app.get('/img/a/truong/:school/:file', (req, res) => {
  const { school, file } = req.params;
  if (!/^[a-z0-9_]+$/i.test(school) || !/^[a-z0-9_]+\.(jpe?g|png|webp)$/i.test(file)) {
    return res.status(404).send('Không có ảnh');
  }
  const key = `${school}/${file}`;
  if (mem.truongImages.has(key)) {
    res.setHeader('content-type', file.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg');
    return res.send(mem.truongImages.get(key));
  }
  const ct = file.toLowerCase().endsWith('.png') ? 'image/png' : file.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/jpeg';
  return sendLocalFile(res, `engine/assets/truong/${school}/${file}`, ct, 'private, max-age=604800');
});

app.get('/api/truong/:id', async (req, res) => {
  if (!/^[a-z0-9_]+$/.test(req.params.id)) return res.json({});
  try {
    return res.json(JSON.parse(await readUtf8(`truong_data/${req.params.id}.json`)));
  } catch {
    return res.json({});
  }
});

app.post('/api/truong-anh', (req, res) => {
  const { school, name, b64 } = req.body || {};
  const sid = String(school || '').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);
  const nm = String(name || '').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);
  if (!sid || !nm || !b64) return res.status(400).json({ error: 'Thiếu trường, tên ảnh hoặc ảnh.' });
  mem.truongImages.set(`${sid}/${nm}.jpg`, Buffer.from(b64, 'base64'));
  KHO_MEMO = null;
  return res.json({ ok: true, file: `${nm}.jpg` });
});

app.get('/api/nhac', async (_req, res) => {
  const [entries, meta] = await Promise.all([listDirSafe('engine/assets/nhac'), getNhacMeta()]);
  const filesSet = new Set(entries.filter((e) => e.isFile() && /\.(m4a|mp3|aac|wav|ogg)$/i.test(e.name)).map((e) => e.name));
  for (const k of mem.nhacFiles.keys()) filesSet.add(k);
  const list = [...filesSet]
    .map((f) => {
      const k = f.replace(/\.[^.]+$/, '');
      const m = meta[k] || {};
      return { key: k, file: f, ten: m.ten || k.replace(/_/g, ' '), mo_ta: m.mo_ta || 'Nhạc tải lên', tu_soan: !!m.tu_soan };
    })
    .sort((a, b) => (b.tu_soan - a.tu_soan) || (a.key === 'nhe_nhang' ? -1 : 0));
  res.json({ list });
});

app.get('/a/nhac/:file', (req, res) => {
  const m = req.params.file.match(/^([a-z0-9_]+)\.(m4a|mp3|aac|wav|ogg)$/i);
  if (!m) return res.status(404).send('Không có');
  const ct = { m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg' }[m[2].toLowerCase()];
  if (mem.nhacFiles.has(req.params.file)) {
    res.setHeader('content-type', ct);
    return res.send(mem.nhacFiles.get(req.params.file));
  }
  return sendLocalFile(res, `engine/assets/nhac/${req.params.file}`, ct, 'private, max-age=86400');
});

app.post('/api/nhac', async (req, res) => {
  const b = req.body || {};
  const ext = String(b.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!['m4a', 'mp3', 'aac', 'wav', 'ogg'].includes(ext)) return res.status(400).json({ error: 'Chỉ nhận file nhạc mp3, m4a, aac, wav, ogg.' });
  const ten = String(b.ten || '').trim().slice(0, 50);
  const key = 'tl_' + ten.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  if (key === 'tl_') return res.status(400).json({ error: 'Đặt tên cho bài nhạc.' });
  if (!b.b64 || b.b64.length > 20e6) return res.status(400).json({ error: 'File trống hoặc quá lớn (tối đa khoảng 14 MB).' });
  mem.nhacFiles.set(`${key}.${ext}`, Buffer.from(b.b64, 'base64'));
  const meta = await getNhacMeta();
  meta[key] = { ten, mo_ta: String(b.nguon || 'Nhạc tải lên').slice(0, 120) };
  return res.json({ ok: true, key });
});

app.post('/api/kho-them', async (req, res) => {
  if (!checkOrigin(req, res)) return;
  const b = req.body || {};
  const ext = String(b.ext || 'png').toLowerCase().replace(/[^a-z]/g, '');
  if (!['png', 'jpg', 'jpeg', 'webp'].includes(ext)) return res.status(400).json({ error: 'Chỉ nhận ảnh png, jpg, webp.' });
  const names = (Array.isArray(b.names) ? b.names : []).map((x) => String(x || '').trim().slice(0, 60));
  if (!b.b64) return res.status(400).json({ error: 'Chưa có ảnh.' });
  if (b.b64.length > 14e6) return res.status(400).json({ error: 'Ảnh quá lớn (tối đa khoảng 10 MB).' });
  if (!names.some((x) => x && x !== '-')) return res.status(400).json({ error: 'Hãy đặt tên cho hình (VD: phỏng vấn visa).' });
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  // Store immediately as available in memory for single-image uploads in local preview
  if (!b.grid) {
    await getKhoData();
    const first = names.find((x) => x && x !== '-');
    const slug = first.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || id;
    mem.khoImages.set(slug, Buffer.from(b.b64, 'base64'));
    const kws = Array.isArray(b.tu_khoa)
      ? (Array.isArray(b.tu_khoa[0]) ? b.tu_khoa[0] : b.tu_khoa)
          .map((x) => String(x || '').trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, 12)
      : [];
    mem.khoMeta[slug] = { ten: first, tu_khoa: kws, tu_them: 1 };
    KHO_MEMO = null;
    return res.json({ ok: true, id, name: slug });
  }
  return res.json({ ok: true, id });
});

app.post('/api/kho-sua', async (req, res) => {
  if (!checkOrigin(req, res)) return;
  const b = req.body || {};
  const nm = String(b.name || '').trim();
  if (!/^[a-z0-9_]{1,80}$/.test(nm)) return res.status(400).json({ error: 'Mã hình không hợp lệ.' });
  const kho = await getKhoData();
  if (!kho.names.includes(nm)) return res.status(404).json({ error: 'Không tìm thấy hình trong kho.' });
  const ten = String(b.ten || '').trim().slice(0, 80);
  if (ten.length < 2) return res.status(400).json({ error: 'Tên hình cần ít nhất 2 ký tự.' });
  const tu_khoa = (Array.isArray(b.tu_khoa) ? b.tu_khoa : String(b.tu_khoa || '').split(','))
    .map((x) => String(x || '').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 16);
  const prev = mem.khoMeta[nm] || {};
  mem.khoMeta[nm] = { ...prev, ten, tu_khoa, da_sua: 1 };
  if (b.anh) {
    const parsed = parseSafeImageDataUrl(b.anh);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    mem.khoImages.set(nm, parsed.buf);
  }
  KHO_MEMO = null;
  return res.json({ ok: true, name: nm, meta: mem.khoMeta[nm] });
});

app.post('/api/kho-chon', (_req, res) => {
  return res.status(503).json({ error: 'Chưa bật máy tự chọn hình (Workers AI chỉ có trên Cloudflare Workers).' });
});

app.post('/api/kho-ve', async (req, res) => {
  const b = req.body || {};
  const nm = String(b.name || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 60);
  const im = String(b.b64 || '');
  if (!/^ve_[a-z0-9]/.test(nm) || !im.startsWith('iVBOR')) return res.status(400).json({ error: 'Hình không hợp lệ.' });
  if (im.length > 4e6) return res.status(400).json({ error: 'Hình quá lớn.' });
  await getKhoData();
  mem.khoImages.set(nm, Buffer.from(im, 'base64'));
  mem.khoMeta[nm] = {
    ten: String(b.ten || nm).slice(0, 80),
    tu_khoa: (Array.isArray(b.tu_khoa) ? b.tu_khoa : []).map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 8),
    may_ve: 1,
  };
  KHO_MEMO = null;
  return res.json({ ok: true, name: nm });
});

app.get('/api/kho-cho', (_req, res) => res.json({ n: mem.khoPendingCount }));

app.post('/api/kho-xoa', async (req, res) => {
  if (!checkOrigin(req, res)) return;
  const nm = String((req.body && req.body.name) || '').replace(/[^a-z0-9_]/g, '');
  if (!nm) return res.status(400).json({ error: 'Mã hình không hợp lệ.' });
  await getKhoData();
  mem.khoImages.delete(nm);
  if (mem.khoMeta && mem.khoMeta[nm]) delete mem.khoMeta[nm];
  KHO_MEMO = null;
  return res.json({ ok: true });
});

app.get('/img/kho/:name.png', (req, res) => {
  if (!/^[a-z0-9_]+$/.test(req.params.name)) return res.status(404).send('Không có hình');
  if (mem.khoImages.has(req.params.name)) {
    res.setHeader('content-type', 'image/png');
    return res.send(mem.khoImages.get(req.params.name));
  }
  return sendLocalFile(res, `engine/assets/kho/${req.params.name}.png`, 'image/png', 'private, max-age=604800');
});

// ---------- THƯ VIỆN UNIFIED CRUD & CANVAS BRIDGE ----------
const TV_SECTIONS = new Set([
  'am_canh', 'am_vai', 'am_cuchi', 'am_netmat', 'am_dovat',
  'kt_nv', 'kt_canh', 'kt_dovat', 'kt_cuchi', 'kt_netmat',
  'ph_nv', 'ph_canh',
]);

app.get('/api/thuvien/muc', (_req, res) => {
  res.json({ items: mem.thuVien.items, overrides: mem.thuVien.overrides });
});

app.post('/api/thuvien/muc', (req, res) => {
  if (!checkOrigin(req, res)) return;
  const b = req.body || {};
  const section = String(b.section || '');
  if (!TV_SECTIONS.has(section)) return res.status(400).json({ error: 'Phân mục không hợp lệ.' });
  const rawId = String(b.id || '').trim() || `tv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  if (!/^[a-z0-9_:-]{1,80}$/i.test(rawId)) return res.status(400).json({ error: 'Mã mục không hợp lệ.' });
  const ten = String(b.ten || '').trim().slice(0, 80);
  if (ten.length < 1) return res.status(400).json({ error: 'Tên mục không được để trống.' });
  const entry = {
    id: rawId,
    section,
    ten,
    nhom: String(b.nhom || '').trim().slice(0, 48),
    k: String(b.k || '').trim().slice(0, 240),
    lenh: String(b.lenh || '').trim().slice(0, 180),
    am: String(b.am || '').trim().slice(0, 40),
    giong: String(b.giong || '').trim().slice(0, 40),
    ghichu: String(b.ghichu || '').trim().slice(0, 500),
    updatedAt: new Date().toISOString(),
  };
  let anhUrl = '';
  if (b.anh) {
    const parsed = parseSafeImageDataUrl(b.anh);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const imgKey = `${section}_${rawId.replace(/[^a-z0-9_-]/gi, '_')}`;
    mem.thuVienImages.set(imgKey, parsed);
    anhUrl = `/api/thuvien/anh/${encodeURIComponent(imgKey)}?t=${Date.now()}`;
  }
  if (b.la_moi) {
    const existingIdx = mem.thuVien.items.findIndex((x) => x.section === section && x.id === rawId);
    const saved = {
      ...entry,
      anh: anhUrl || (existingIdx >= 0 ? mem.thuVien.items[existingIdx].anh : ''),
      tu_them: true,
    };
    if (existingIdx >= 0) mem.thuVien.items[existingIdx] = saved;
    else mem.thuVien.items.push(saved);
    return res.json({ ok: true, item: saved, mode: 'custom' });
  }
  const key = `${section}:${rawId}`;
  const prevOv = mem.thuVien.overrides[key] || {};
  mem.thuVien.overrides[key] = { ...entry, anh: anhUrl || prevOv.anh || '' };
  return res.json({ ok: true, override: mem.thuVien.overrides[key], mode: 'override' });
});

app.post('/api/thuvien/muc-xoa', (req, res) => {
  if (!checkOrigin(req, res)) return;
  const b = req.body || {};
  const section = String(b.section || '');
  const id = String(b.id || '').trim();
  if (!TV_SECTIONS.has(section) || !/^[a-z0-9_:-]{1,80}$/i.test(id)) {
    return res.status(400).json({ error: 'Yêu cầu xoá không hợp lệ.' });
  }
  const key = `${section}:${id}`;
  delete mem.thuVien.overrides[key];
  const before = mem.thuVien.items.length;
  mem.thuVien.items = mem.thuVien.items.filter((x) => !(x.section === section && x.id === id));
  const imgKey = `${section}_${id.replace(/[^a-z0-9_-]/gi, '_')}`;
  mem.thuVienImages.delete(imgKey);
  return res.json({ ok: true, removedCustom: before !== mem.thuVien.items.length });
});

app.get('/api/thuvien/anh/:key', (req, res) => {
  const key = String(req.params.key || '').replace(/\.(png|jpg|webp)$/i, '');
  if (!/^[a-z0-9_-]{1,120}$/i.test(key)) return res.status(404).send('Không có');
  const rec = mem.thuVienImages.get(key);
  if (!rec) return res.status(404).send('Không có');
  res.setHeader('content-type', rec.ct);
  res.setHeader('cache-control', 'private, max-age=60');
  return res.send(rec.buf);
});

app.get('/thu-vien/xem-am', (_req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.send(`<!doctype html><html lang="vi"><meta charset="utf-8"><body style="margin:0;background:#fff">
<script src="/am/all.js?v=7"></script>
<script>(()=>{
const COT=/^(trai_ngheo|co_tam|co_cam|di_ghe|but|vua|hoang_hau|hoang_tu|cong_chua|linh|phu_ong|me_ngheo|yeu_quai|bom)$/;
const slug=s=>String(s||'').normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').replace(/đ/g,'d').replace(/Đ/g,'D').toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,'').slice(0,55)||'muc';
const hex=c=>(typeof c==='string'&&/^#[0-9a-f]{3,6}$/i.test(c))?c:'';
const getCatalog=()=>({
  canh:Object.entries(typeof KHO!=='undefined'&&KHO||{}).filter(([,v])=>v&&!v.tu&&v.ten).map(([id,v])=>({id:slug(id),rawId:id,ten:v.ten,nhom:v.kenh==='cotich'?'Cảnh cổ tích':'Cảnh du học',k:(Array.isArray(v.buoi)?v.buoi.join(', '):(v.b||'')),am:(Array.isArray(v.buoi)?v.buoi[0]:(v.b||''))||'',buoi:Array.isArray(v.buoi)?v.buoi[0]:(v.b||'sang'),lenh:'CẢNH: '+v.ten,anh:v.anh2d||''})),
  vai:Object.entries(typeof VAI!=='undefined'&&VAI||{}).filter(([,v])=>v&&v.ten&&!v.tu).map(([id,v])=>({id:slug(v.id||id),rawId:v.id||id,ten:v.ten,nhom:COT.test(v.id||id)?'Cổ tích':'Hiện đại / Du học',k:'',lenh:'VAI: '+v.ten+' = '+v.ten,anh:v.anh2d&&v.anh2d.dung||'',anh2d:v.anh2d?{dung:v.anh2d.dung||'',noi:v.anh2d.noi||'',cuoi:v.anh2d.cuoi||'',buon:v.anh2d.buon||''}:null,sw:{da:hex(v.da&&v.da[0])||'#f3c39e',ao:hex(v.ao&&v.ao[0])||'#e8e4dc',quan:hex(v.quan&&v.quan[0])||'#3c5385',toc:hex(v.toc_&&v.toc_[0])||'#2a2228',tap:v.tapde?hex(v.tap&&v.tap[0])||'#b84336':'',nu:!!v.nu,non:!!v.non,vay:!!v.vay,kinh:!!(v.mat&&v.mat.kinh),chom:v.toc===8}})),
  nghe:Object.entries(typeof NGHE!=='undefined'?NGHE:{}).map(([ten,mota])=>({id:'nghe_'+slug(ten),rawId:ten,ten,nhom:'Nghề nghiệp / kiểu người',k:String(mota||''),lenh:'VAI: Tên = '+ten})),
  dovat:Object.entries(typeof VAT!=='undefined'?VAT:{}).filter(([,v])=>v&&!v.tu&&v.ten).map(([id,v])=>({id:slug(id),rawId:id,ten:v.ten,nhom:v.cam==='dat'?'Đồ đặt trong cảnh':'Đồ cầm tay',cam:v.cam||'',k:(v.goi||[]).join(', '),lenh:v.cam==='dat'?'ĐẶT: '+v.ten:'cầm '+v.ten})),
  cuchi:Object.keys(typeof CUCHI!=='undefined'?CUCHI:{}).map(id=>({id:'cc_'+slug(id),rawId:id,ten:id,nhom:id==='nói'||id==='đi vào'?'Tự động':'Cử chỉ diễn xuất',k:(typeof CU_KHAC!=='undefined'&&CU_KHAC[id]?CU_KHAC[id].join(', '):''),lenh:'[Tên: '+id+']'})),
  netmat:(typeof NET!=='undefined'?NET:[]).map(([ma,ds])=>({id:'nm_'+slug(ma),rawId:ma,ten:ds[0]||ma,nhom:'Nét mặt',k:ds.join(', '),lenh:ds[0]||ma}))
});
let glLost=false,NThumb=null;
const ensureThumbN=()=>{
  if(!NThumb){
    try{L_=L_||{};L_.hoa=L_.hoa||(R=>[...Array(34)].map(()=>[R(),R(),R(),R()]))(sr(77));}catch{}
    NThumb=new Nguoi3D(270,480);
    NThumb.c.addEventListener('webglcontextlost',(ev)=>{ev.preventDefault();glLost=true;},false);
    NThumb.c.addEventListener('webglcontextrestored',()=>{glLost=false;},false);
  }
  if(glLost||!NThumb.g||NThumb.g.isContextLost())throw new Error('WebGL busy');
  return NThumb;
};
const ensureKN=()=>{
  if(typeof KN==='undefined'||!KN){
    try{L_=L_||{};L_.hoa=L_.hoa||(R=>[...Array(34)].map(()=>[R(),R(),R(),R()]))(sr(77));}catch{}
    const N=new Nguoi3D(W,H);
    N.c.addEventListener('webglcontextlost',(ev)=>{ev.preventDefault();glLost=true;},false);
    N.c.addEventListener('webglcontextrestored',()=>{glLost=false;},false);
    KN={N,ao:{nam:aoNguoi(0),nam_balo:aoNguoi(1),nam_lam:aoNguoi(0),me:aoVai('me'),chu_quan:aoVai('chu')}};
  }
  if(glLost||!KN.N||!KN.N.g||KN.N.g.isContextLost())throw new Error('WebGL busy');
  return KN;
};
const outVai=document.createElement('canvas');outVai.width=240;outVai.height=320;const gVai=outVai.getContext('2d');
const outCanh=document.createElement('canvas');outCanh.width=240;outCanh.height=360;const gCanh=outCanh.getContext('2d');
const drawVai=(id)=>{
  const k=typeof VAI!=='undefined'&&VAI[id];if(!k)return '';
  const N=ensureThumbN();const tw=270,th=480,sc=tw/W;
  gVai.setTransform(1,0,0,1,0,0);gVai.globalAlpha=1;gVai.filter='none';
  const G=gVai.createLinearGradient(0,0,0,320);G.addColorStop(0,'#bfe0f4');G.addColorStop(1,'#f6e8cc');
  gVai.fillStyle=G;gVai.fillRect(0,0,240,320);
  const n=NGUOI_THU(id,0,2.2,-.15);
  n.d=dien(b=>({...dung(b,1),x:0,y:0,z:2.2,yaw:Math.PI-.18,dau:[.02,0,.03],ikT:[-.24,.02,.12,-.9,-.4,-.1],ikP:[.24,.02,.12,.9,-.4,-.1],sc:k.sc||1}),1);
  const cam={x:0,y:1.0,z:-1.2,f:1950*sc,hor:1010*sc};
  N.anh(N.tS,aoCua(id));
  const B=BUOI.nhaSang;
  const img=N.ve(cam,n.d,matVai(id,'cuoi',{nx:.1}),{vien:1.8,khongBaLo:1,vai:k,L:[-.38,.6,-.62],MS:B.MS,MB:B.MB,RIM:B.RIM,RD:[.75,.5,.45]});
  const sh=Math.round(tw*320/240),sy=Math.max(0,Math.round((th-sh)*0.4));
  gVai.drawImage(img,0,sy,tw,sh,0,0,240,320);
  return outVai.toDataURL('image/jpeg',.82);
};
const drawCanh=(id)=>{
  if(typeof KHO==='undefined'||!KHO[id]||typeof moCanh!=='function'||typeof veCanh!=='function')return '';
  const {N}=ensureKN();const gl=N.g;
  const made={tex:[],rb:[],buf:[],fb:[],vao:[],prog:[],sh:[]};
  const wrap=(m,arr)=>{const orig=gl[m].bind(gl);gl[m]=(...a)=>{const o=orig(...a);if(o)arr.push(o);return o;};return orig;};
  const origs={
    createTexture:wrap('createTexture',made.tex),
    createRenderbuffer:wrap('createRenderbuffer',made.rb),
    createBuffer:wrap('createBuffer',made.buf),
    createFramebuffer:wrap('createFramebuffer',made.fb),
    createVertexArray:wrap('createVertexArray',made.vao),
    createProgram:wrap('createProgram',made.prog),
    createShader:wrap('createShader',made.sh),
  };
  let S=null;
  try{
    S=moCanh(id,undefined);
  }finally{
    for(const k in origs)gl[k]=origs[k];
  }
  try{
    const g=G0;g.setTransform(1,0,0,1,0,0);g.globalAlpha=1;g.filter='none';
    const cam={x:0,y:1.35,z:-1,f:1330,hor:930,...(S.cam||{})};
    veCanh(S,g,cam,[],1);
    if(BUOI[S.b].loc==='dem'||S.toi)phuDem(g);else phu(g);
    gCanh.clearRect(0,0,240,360);gCanh.drawImage(C,0,0,W,H,0,0,240,360);
    return outCanh.toDataURL('image/jpeg',.80);
  }finally{
    if(S&&S.a){S.a.width=0;S.a.height=0;}
    if(S&&S.am_){S.am_.width=0;S.am_.height=0;}
    gl.bindFramebuffer(gl.FRAMEBUFFER,null);
    gl.bindVertexArray(null);
    made.tex.forEach(x=>gl.deleteTexture(x));
    made.rb.forEach(x=>gl.deleteRenderbuffer(x));
    made.buf.forEach(x=>gl.deleteBuffer(x));
    made.fb.forEach(x=>gl.deleteFramebuffer(x));
    made.vao.forEach(x=>gl.deleteVertexArray(x));
    made.prog.forEach(x=>gl.deleteProgram(x));
    made.sh.forEach(x=>gl.deleteShader(x));
  }
};
const cache=new Map();
const saveCache=(k,v)=>{if(cache.size>=160)cache.delete(cache.keys().next().value);cache.set(k,v);};
const send=(m)=>parent.postMessage(m,location.origin);
addEventListener('message',(e)=>{
  if(e.source!==parent||e.origin!==location.origin||!e.data)return;
  if(e.data.t==='init'){send({t:'am_cat',data:getCatalog()});return;}
  if(e.data.t==='thumb'){
    const{key,kind,id,reqId}=e.data;
    if(cache.has(key)){send({t:'am_thumb',key,reqId,url:cache.get(key)});return;}
    try{
      let url='';
      if(kind==='vai')url=drawVai(id);
      else if(kind==='do'&&typeof anhVat==='function'){ensureKN();const cv=anhVat(id,220);url=cv.toDataURL('image/png');cv.width=0;cv.height=0;}
      else if(kind==='canh')url=drawCanh(id);
      if(url)saveCache(key,url);
      send({t:'am_thumb',key,reqId,url});
    }catch(er){send({t:'am_thumb',key,reqId,url:'',err:glLost?'GPU đang bận':'Không vẽ được'});}
  }
});
send({t:'am_ready'});
})();</script></body></html>`);
});

app.get('/thu-vien/xem-kt', (_req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.send(`<!doctype html><html lang="vi"><meta charset="utf-8"><body style="margin:0;background:#fff">
<canvas id="c" width="1080" height="1920" hidden></canvas>
<script src="/kt/all.js?v=1"></script>
<script>(()=>{
const slug=s=>String(s||'').normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').replace(/đ/g,'d').replace(/Đ/g,'D').toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_|_$/g,'').slice(0,55)||'muc';
const getCatalog=()=>({
  nv:(typeof KHO!=='undefined'?KHO:[]).flatMap(([nhom,L])=>L.map(([ma,ten,,e])=>({id:slug(ma),rawId:ma,ten,nhom,k:'',giong:(typeof GIONG!=='undefined'&&GIONG[ma])||'',e:e||'n',lenh:'VAI: '+ten+' = '+ten}))),
  canh:Object.entries(typeof NOI!=='undefined'?NOI:{}).map(([ma,ds])=>({id:ma.replace('/','__'),rawId:ma,ten:ds[0]||ma,nhom:ma.startsWith('cu/')?'Dùng chung (Người que)':'Kịch tính gốc',k:ds.join(', '),am:(typeof TIENG!=='undefined'&&TIENG[ma])||'phong',src:typeof DUONG==='function'?DUONG(ma):'',lenh:'CẢNH: '+(ds[0]||ma)})),
  dovat:(typeof TEN_DO!=='undefined'?TEN_DO:[]).map(ten=>({id:'do_'+slug(ten),rawId:ten,ten,nhom:'Đồ vật',k:(typeof DO_KHAC!=='undefined'&&DO_KHAC[ten]?DO_KHAC[ten].join(', '):''),lenh:'HÌNH: '+ten})),
  cuchi:Object.keys(typeof CU!=='undefined'?CU:{}).map(id=>({id:'cc_'+slug(id),rawId:id,ten:id,nhom:'Cử chỉ',k:'',lenh:'('+id+')'})),
  netmat:(typeof MAT!=='undefined'?MAT:[]).map(([ma,ds])=>({id:'nm_'+slug(ma),rawId:ma,ten:ds[0]||ma,nhom:'Nét mặt',k:ds.join(', '),lenh:ds[0]||ma}))
});
const cv=document.createElement('canvas');cv.width=220;cv.height=220;const g=cv.getContext('2d');
const cache=new Map();
const saveCache=(k,v)=>{if(cache.size>=160)cache.delete(cache.keys().next().value);cache.set(k,v);};
const send=(m)=>parent.postMessage(m,location.origin);
addEventListener('message',(e)=>{
  if(e.source!==parent||e.origin!==location.origin||!e.data)return;
  if(e.data.t==='init'){send({t:'kt_cat',data:getCatalog()});return;}
  if(e.data.t==='thumb'){
    const{key,kind,id,e:ex,reqId}=e.data;
    if(cache.has(key)){send({t:'kt_thumb',key,reqId,url:cache.get(key)});return;}
    try{
      let url='';
      g.setTransform(1,0,0,1,0,0);g.globalAlpha=1;g.clearRect(0,0,220,220);
      if(kind==='nv'&&typeof AI!=='undefined'&&AI[id]&&typeof nguoi==='function'){
        const z=.7/(AI[id].be||AI[id].to||1);
        g.save();nguoi(g,id,{x:110,y:118+326*.7,s:z*.86,e:ex||AI[id].e||'n',t:1,bay:1});g.restore();
        url=cv.toDataURL('image/png');
      }else if(kind==='do'&&typeof DO!=='undefined'&&DO[id]){
        g.save();g.translate(110,112);g.scale(.4,.4);DO[id](g,'',1);g.restore();
        url=cv.toDataURL('image/png');
      }
      if(url)saveCache(key,url);
      send({t:'kt_thumb',key,reqId,url});
    }catch(er){send({t:'kt_thumb',key,reqId,url:'',err:'Không vẽ được'});}
  }
});
send({t:'kt_ready'});
})();</script></body></html>`);
});

app.get('/api/giong', async (_req, res) => {
  const entries = await listDirSafe('engine/assets/giong');
  const clonesSet = new Set(entries.filter((e) => e.isFile() && /\.(wav|mp3|m4a|aac|ogg|webm|mp4)$/i.test(e.name)).map((e) => e.name));
  for (const k of mem.giongFiles.keys()) clonesSet.add(k);
  let voices = [];
  if (hasGitHub()) {
    const rels = (await ghJson('/releases?per_page=100')) || [];
    for (const r of rels) {
      let info = {};
      try { info = JSON.parse(r.body || '{}'); } catch { /* ignore */ }
      if (Array.isArray(info.voices) && info.voices.length) { voices = info.voices; break; }
    }
  }
  res.json({ voices, clones: [...clonesSet] });
});

app.post('/api/giong', (req, res) => {
  const { name, b64, ext } = req.body || {};
  const safe = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  const e = String(ext || 'm4a').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!safe || !b64) return res.status(400).json({ error: 'Thiếu tên hoặc file ghi âm.' });
  if (b64.length > 6_000_000) return res.status(400).json({ error: 'File quá lớn, hãy ghi âm 10–15 giây thôi.' });
  mem.giongFiles.set(`${safe}.${e}`, Buffer.from(b64, 'base64'));
  return res.json({ ok: true, file: `${safe}.${e}` });
});

app.post('/api/viet', async (req, res) => {
  if (!env.CLAUDE_KEY) {
    return res.status(400).json({
      error: 'Chưa có khoá Claude API (CLAUDE_KEY). Tạm thời anh nhắn chủ đề cho Claude trong khung chat, hoặc dùng nút "Chép câu lệnh" với ChatGPT/Gemini.',
    });
  }
  try {
    const { system, user } = req.body || {};
    if (!system || !user) return res.status(400).json({ error: 'Thiếu nội dung.' });
    const kho = await getKhoData();
    const list = kho.names.map((n) => `${n}: ${(kho.meta[n] && kho.meta[n].ten) || n.replace(/_/g, ' ')}`).join('\n');
    const sys = `${system}\n\nKHO HÌNH (chọn hình hợp nhất cho mỗi Ô, ghi "@tên_hình" ở cuối dòng chữ to | chữ nhỏ; không lặp hình; Ô cuối dùng @logo):\n${list}\n\nTrả kịch bản (kể cả phần KIỂM TRA) trong MỘT khối \`\`\` duy nhất.`;
    return res.json(await claudeWrite(sys, user));
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
});

app.get('/api/nghethu', async (_req, res) => {
  if (!hasGitHub()) return res.json({ items: [], running: false, at: null });
  const rel = await ghJson('/releases/tags/giong-mau');
  if (!rel) {
    const runs = await ghJson('/actions/workflows/nghe-thu.yml/runs?per_page=1');
    const run = runs && runs.workflow_runs && runs.workflow_runs[0];
    return res.json({ items: [], running: !!(run && run.status !== 'completed'), at: null });
  }
  const meta = (rel.assets || []).find((a) => a.name === 'giong.json');
  let list = [];
  if (meta) {
    const r = await gh(`/releases/assets/${meta.id}`, { headers: { accept: 'application/octet-stream' } });
    try { list = await r.json(); } catch { list = []; }
  }
  const ids = Object.fromEntries((rel.assets || []).map((a) => [a.name, a.id]));
  const runs = await ghJson('/actions/workflows/nghe-thu.yml/runs?per_page=1');
  const run = runs && runs.workflow_runs && runs.workflow_runs[0];
  return res.json({
    items: list.filter((x) => ids[x.file]).map((x) => ({ label: x.label, id: ids[x.file] })),
    at: rel.created_at,
    running: !!(run && run.status !== 'completed'),
  });
});

app.post('/api/nghethu', async (_req, res) => {
  if (!hasGitHub()) return res.status(502).json({ error: 'Cần cấu hình GH_TOKEN và REPO để chạy nghe thử giọng trên GitHub Actions.' });
  const r = await gh('/actions/workflows/nghe-thu.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
  if (!r.ok) return res.status(502).json({ error: `GitHub không nhận lệnh (${r.status})` });
  return res.json({ ok: true });
});

app.get('/a/giong/:id', async (req, res) => {
  if (!hasGitHub() || !/^\d+$/.test(req.params.id)) return res.status(404).send('Không có');
  const r = await gh(`/releases/assets/${req.params.id}`, { headers: { accept: 'application/octet-stream' }, redirect: 'manual' });
  const loc = r.headers.get('location');
  const range = req.headers.range;
  const src = loc ? await fetch(loc, { headers: range ? { range } : {} }) : r;
  res.setHeader('content-type', 'audio/mp4');
  res.setHeader('accept-ranges', 'bytes');
  res.setHeader('cache-control', 'private, max-age=86400');
  for (const k of ['content-length', 'content-range']) {
    const v = src.headers.get(k);
    if (v) res.setHeader(k, v);
  }
  return res.status(src.status === 206 ? 206 : 200).send(Buffer.from(await src.arrayBuffer()));
});

app.post('/api/chep-loi', async (req, res) => {
  const link = String((req.body && req.body.url) || '').trim();
  if (!/^https?:\/\/([a-z0-9-]+\.)*(tiktok\.com|facebook\.com|fb\.watch|youtube\.com|youtu\.be|instagram\.com)\//i.test(link)) {
    return res.status(400).json({ error: 'Hãy dán link video TikTok, Facebook, YouTube hoặc Instagram.' });
  }
  if (!env.SUPADATA_KEY) {
    return res.status(400).json({ error: 'Chưa gắn khoá lấy lời video (SUPADATA_KEY). Tạm thời anh tự dán lời video vào ô bên dưới.' });
  }
  try {
    const r = await supadata(`?text=true&mode=auto&lang=vi&url=${encodeURIComponent(link)}`);
    const d = await r.json().catch(() => ({}));
    if (r.status === 202 && d.jobId) return res.json({ job: String(d.jobId) });
    if (!r.ok || r.status === 206) throw new Error(loiSupadata(r.status, d));
    return res.json(gonLoi(d.content));
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }
});

app.get('/api/chep-loi/:job', async (req, res) => {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(req.params.job)) return res.status(400).json({ error: 'Mã không hợp lệ' });
  if (!env.SUPADATA_KEY) return res.status(400).json({ error: 'Chưa gắn khoá lấy lời video.' });
  try {
    const r = await supadata(`/${encodeURIComponent(req.params.job)}`);
    const d = await r.json().catch(() => ({}));
    if (r.status === 429 || r.status >= 500) return res.json({ job: req.params.job });
    if (!r.ok) throw new Error(loiSupadata(r.status, d));
    if (d.status === 'failed') throw new Error(loiSupadata(500, d));
    if (d.status && d.status !== 'completed') return res.json({ job: req.params.job });
    return res.json(gonLoi(d.content));
  } catch (e) {
    return res.status(422).json({ error: String(e.message || e) });
  }
});

app.get('/api/mau-truong', (_req, res) => {
  return sendLocalFile(res, 'KICH_BAN_TRUONG_MAU.txt', 'text/plain; charset=utf-8', 'no-store');
});

app.get('/api/phatam', async (_req, res) => res.json(await getPhatAm()));
app.post('/api/phatam', async (req, res) => {
  const body = req.body || {};
  const map = await getPhatAm();
  for (const [k, v] of Object.entries(body.add || {})) {
    const kk = String(k).trim();
    const vv = String(v).trim();
    if (kk && vv) map[kk] = vv;
  }
  for (const k of body.remove || []) delete map[k];
  return res.json({ ok: true, map });
});

app.post('/api/tao', async (req, res) => {
  try {
    const { script, voice, phone, cta, nhac, nhac_vol, mau } = req.body || {};
    if (!script || script.trim().length < 20) return res.status(400).json({ error: 'Kịch bản quá ngắn.' });
    if (script.length > 60000) return res.status(400).json({ error: 'Kịch bản quá dài (tối đa khoảng 15 phút).' });
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const out = await dispatchJob('job', WF, id, {
      id,
      script,
      voice: voice || 'auto:nam',
      phone: String(phone || '').slice(0, 60),
      cta: cta !== false,
      nhac: String(nhac ?? 'nhe_nhang').replace(/[^a-z0-9_]/g, '').slice(0, 50) || 'tat',
      nhac_vol: Math.max(0, Math.min(100, Number(nhac_vol ?? 50) || 0)),
      mau: mau === 'het' ? 'het' : 'it',
    });
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }
});

app.get('/api/trangthai/:id', async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(400).json({ error: 'Mã không hợp lệ' });
  res.json(await getJobStatus(req.params.id));
});
app.get(['/v/:id', '/v/:id/:mode'], async (req, res) => {
  if (!/^[a-z0-9]+$/.test(req.params.id)) return res.status(404).send('Không có');
  const mode = req.params.mode || '';
  if (mode && !['tai', 'bia'].includes(mode)) return res.status(404).send('Không có');
  return videoProxy(req, res, req.params.id, mode === 'tai' ? '1' : mode === 'bia' ? 'bia' : '');
});
app.get('/api/ds', async (req, res) => res.json(await dsPhim(req, 'job-', () => ({}))));
app.post('/api/xoa', async (req, res) => {
  await deleteRelease('job', req.body && req.body.id);
  res.json({ ok: true });
});

// Fallback 404
app.use((_req, res) => res.status(404).json({ error: 'Không tìm thấy' }));

// Error handler
app.use((err, _req, res, _next) => {
  res.status(500).json({ error: `Lỗi máy chủ: ${(err && err.message) || err}` });
});

app.listen(PORT, HOST, () => {
  console.log(`Xưởng Video running at http://${HOST}:${PORT}`);
});
