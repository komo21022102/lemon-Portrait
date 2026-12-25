// 故事頁自動更新：抓 Instagram 新貼文 → 下載照片轉 WebP → 在 stories.html 最上面加卡片。
// 由 .github/workflows/ig-stories.yml 每天執行；不需要安裝任何套件，只用到 cwebp。
//   IG_TOKEN  Instagram 長效權杖（GitHub Secret，不可寫進檔案）
//   IG_TAG    選填：只收錄內文有這個 #標籤 的貼文；留空＝全部新貼文
import { readFile, writeFile, mkdtemp, rm, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const run = promisify(execFile);
const API = process.env.IG_API_BASE || 'https://graph.instagram.com';
const VERSION = 'v27.0';
const ACCOUNT = 'lemonhomeme';
const PAGE = 'stories.html';
const STATE = '.github/ig-sync/state.json';
const IMG_DIR = 'assets/stories';
const MAX_NEW = 12;          // 單次最多新增幾則，避免第一次執行一口氣塞太多
const REFRESH_DAYS = 20;     // 權杖效期 60 天，每 20 天延長一次
const DAY = 864e5;

const secret = (process.env.IG_TOKEN || '').trim();
const tag = (process.env.IG_TAG || '').trim().replace(/^[#＃]/, '');
if (!secret) { console.log('::notice::尚未設定 IG_TOKEN，略過這次更新'); process.exit(0); }

const state = JSON.parse(await readFile(STATE, 'utf8'));

/* ---------- 權杖：延長後的新權杖以 IG_TOKEN 加密後才存檔（repo 是公開的） ---------- */
const key = createHash('sha256').update('ig-sync:' + secret).digest();
const seal = (text) => {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};
const unseal = (b64) => {
  try {
    const b = Buffer.from(b64, 'base64'), d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }   // 換了新的 IG_TOKEN：舊的解不開，改用新的
};
let token = state.token ? unseal(state.token) : null;
if (!token) { token = secret; state.token = seal(secret); state.refreshedAt = new Date().toISOString(); }

const api = async (path, params) => {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries({ ...params, access_token: token })) url.searchParams.set(k, v);
  let res;
  try { res = await fetch(url, { signal: AbortSignal.timeout(30000) }); }
  catch (e) { throw new Error(`連不上 Instagram（${path}）：${e.name}`); }
  const data = await res.json().catch(() => ({}));
  // 只印錯誤訊息，不印網址，避免權杖進到公開的執行紀錄
  if (!res.ok || data.error) throw new Error(`Instagram 回應錯誤（${path}）：${data.error?.message || res.status}`);
  return data;
};

const age = Date.now() - Date.parse(state.refreshedAt);
if (age > REFRESH_DAYS * DAY) {
  try {
    const r = await api('/refresh_access_token', { grant_type: 'ig_refresh_token' });
    if (!r.access_token) throw new Error('沒有收到新的權杖');
    console.log(`::add-mask::${r.access_token}`);
    token = r.access_token; state.token = seal(token); state.refreshedAt = new Date().toISOString();
    console.log('已延長 Instagram 授權');
  } catch (e) {
    if (age > 45 * DAY) throw e;   // 快到期還延長不了：讓執行失敗，GitHub 會寄信通知
    console.log(`::warning::授權延長失敗，明天再試：${e.message}`);
  }
}

/* ---------- 抓新貼文 ---------- */
const me = await api(`/${VERSION}/me`, { fields: 'user_id,username' });
const user = Array.isArray(me.data) ? me.data[0] : me;
if (user.username !== ACCOUNT) throw new Error(`授權的帳號不是 @${ACCOUNT}，已停止更新`);

const { data: media = [] } = await api(`/${VERSION}/${user.user_id}/media`, {
  fields: 'caption,media_type,media_url,thumbnail_url,permalink,shortcode,timestamp,children{media_type,media_url,thumbnail_url}',
  limit: '50',
});
let html = await readFile(PAGE, 'utf8');
const hasTag = (c) => !tag || (c.match(/[#＃][^\s#＃]+/g) || []).some((t) => t.slice(1).toLowerCase() === tag.toLowerCase());
const last = Date.parse(state.lastPost);
const fresh = media.filter((m) => /^[\w-]+$/.test(m.shortcode || '') && Date.parse(m.timestamp) > last && !html.includes(`/${m.shortcode}/ -->`))
  .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
const picked = fresh.filter((m) => hasTag(m.caption || '')).slice(0, MAX_NEW);

/* ---------- 產生卡片 ---------- */
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const captionHtml = (raw) => {
  const text = raw.replace(/\r/g, '').split('\n').map((l) => l.trim())
    .map((l) => (/^([#＃][^\s#＃]+\s*)+$/.test(l) || /^[.．。·•⠀\s]*$/.test(l) ? '' : l)).join('\n')
    .replace(/(\s*[#＃][^\s#＃]+)+\s*$/, '').trim();
  return text.split(/\n{2,}/).filter(Boolean)
    .map((p) => `            <p>${esc(p).replace(/\n/g, '<br />')}</p>`).join('\n');
};
const webpSize = async (file) => {
  const b = await readFile(file);
  if (b.toString('latin1', 12, 16) !== 'VP8 ') throw new Error('圖片格式不符');
  return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
};
const tmp = await mkdtemp(join(tmpdir(), 'ig-'));
await mkdir(IMG_DIR, { recursive: true });
const saveImage = async (url, name) => {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !process.env.IG_API_BASE) throw new Error('圖片網址不是 https');
  const res = await fetch(u, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`圖片下載失敗：${res.status}`);
  const src = join(tmp, 'src'), out = `${IMG_DIR}/${name}.webp`;
  await writeFile(src, Buffer.from(await res.arrayBuffer()));
  await run('cwebp', ['-quiet', '-q', '82', '-noalpha', '-metadata', 'none', src, '-o', out]);
  let size = await webpSize(out);
  if (size[0] > 1080) {
    await run('cwebp', ['-quiet', '-q', '82', '-noalpha', '-metadata', 'none', '-resize', '1080', '0', src, '-o', out]);
    size = await webpSize(out);
  }
  return `              <img src="${out}" alt="" width="${size[0]}" height="${size[1]}" loading="lazy" />`;
};

const cards = [];
for (const m of picked) {
  const items = m.media_type === 'CAROUSEL_ALBUM' ? m.children?.data || [] : [m];
  // 影片用封面圖；Instagram 沒給網址的（例如版權音樂）略過那一張
  const urls = items.map((i) => (i.media_type === 'VIDEO' ? i.thumbnail_url : i.media_url)).filter(Boolean);
  if (!urls.length) { console.log(`::warning::${m.shortcode} 沒有可用的圖片，略過`); continue; }
  const imgs = [];
  for (const [i, url] of urls.entries()) imgs.push(await saveImage(url, `${m.shortcode}-${i + 1}`));
  const link = `https://www.instagram.com/p/${m.shortcode}/`;
  const video = items.some((i) => i.media_type === 'VIDEO');
  const nav = imgs.length < 2 ? '' : `
            <button type="button" class="ig-nav ig-prev" aria-label="上一張">‹</button>
            <button type="button" class="ig-nav ig-next" aria-label="下一張">›</button>
            <div class="ig-dots" aria-hidden="true">${'<i></i>'.repeat(imgs.length)}</div>`;
  const play = video ? `
            <a class="ig-watch" href="${link}" target="_blank" rel="noopener noreferrer">到 IG 看影片</a>` : '';
  cards.push(`        <!-- IG：${link} -->
        <article class="ig-card reveal">
          <div class="ig-media">
            <div class="ig-track">
${imgs.join('\n')}
            </div>${nav}${play}
          </div>
          <div class="ig-text"><div class="ig-body">
${captionHtml(m.caption || '')}
            </div>
            <button type="button" class="ig-toggle" aria-expanded="false">展開全文</button>
          </div>
        </article>
`);
}
await rm(tmp, { recursive: true, force: true });

if (cards.length) {
  const mark = '<div class="ig-grid">\n';
  if (html.split(mark).length !== 2) throw new Error('stories.html 找不到卡片區');
  html = html.replace(mark, () => mark + cards.join('\n') + '\n');
  await writeFile(PAGE, html);
}
if (fresh.length) state.lastPost = new Date(Date.parse(fresh[0].timestamp)).toISOString();
await writeFile(STATE, JSON.stringify(state, null, 2) + '\n');
console.log(`新貼文 ${fresh.length} 則，新增卡片 ${cards.length} 張`);
