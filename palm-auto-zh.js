#!/usr/bin/env node
'use strict';
/*
 * Palm 自动更新 + 自动汉化启动脚本
 *
 * 做法：每次通过本脚本启动官方 Palm（D:\YX\palm\palm.exe），
 *   1. 记录官方 exe 的哈希/版本，检测到更新时记录日志并弹窗提示；
 *   2. 给 Palm 的 WebView2 打开本地调试端口，拦截界面与后端（ipc.localhost）之间的数据，
 *      把模组名称、简介、作者的话、说明文档、更新日志替换成中文后再交给界面。
 * 因为不改动 exe，官方自动更新到任何新版本后，本脚本都能继续汉化。
 * 译文优先读 zh-cache.json（与汉化版共用），没有的条目才联网翻译并写回缓存。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const SCRIPT_DIR = __dirname;
const APP_DATA = process.env.APPDATA
  ? path.join(process.env.APPDATA, 'app.palm.modmanager')
  : path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming', 'app.palm.modmanager');
const DATA_DIR = path.join(APP_DATA, 'palm-auto-zh');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOG_FILE = path.join(DATA_DIR, 'update.log');
const LOCK_FILE = path.join(DATA_DIR, 'injector.lock');
const CACHE_FILE = path.join(APP_DATA, 'zh-cache.json');
const CONFIG_FILE = path.join(SCRIPT_DIR, 'palm-path.txt');
const SEED_FILE = path.join(SCRIPT_DIR, 'zh-seed.json');
const SEED_DIR = path.join(SCRIPT_DIR, 'zh-seed');

// 找到官方 Palm 的 palm.exe：环境变量 → palm-path.txt → 常见安装位置
function resolvePalmExe() {
  const tryPath = (p) => {
    if (!p) return '';
    try {
      const q = String(p).replace(/^\uFEFF/, '').trim().replace(/^"|"$/g, '');
      if (q && fs.existsSync(q) && fs.statSync(q).isFile()) return path.resolve(q);
    } catch {}
    return '';
  };
  const fromEnv = tryPath(process.env.PALM_EXE);
  if (fromEnv) return fromEnv;
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const lines = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (const line of lines) {
        if (line.startsWith('#')) continue;
        const ok = tryPath(line);
        if (ok) return ok;
      }
    }
  } catch {}
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(SCRIPT_DIR, 'palm.exe'),
    path.join(SCRIPT_DIR, '..', 'palm.exe'),
    path.join(local, 'Programs', 'Palm', 'palm.exe'),
    path.join(local, 'Palm', 'palm.exe'),
    path.join(process.env.ProgramFiles || '', 'Palm', 'palm.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Palm', 'palm.exe'),
    'D:\\YX\\palm\\palm.exe',
    'C:\\Program Files\\Palm\\palm.exe',
  ];
  for (const c of candidates) {
    const ok = tryPath(c);
    if (ok) return ok;
  }
  return '';
}

const PALM_EXE = resolvePalmExe();
const DEBUG = !!process.env.PALM_ZH_DEBUG;
const NO_POPUP = !!process.env.PALM_ZH_NO_POPUP;
const SHORT_BUDGET = Number(process.env.PALM_ZH_SHORT_BUDGET || 8000);
const README_BUDGET_BASE = Number(process.env.PALM_ZH_README_BUDGET || 12000);

// ---------- 基础工具 ----------
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const nowStr = () => new Date().toLocaleString('zh-CN', { hour12: false });

function log(msg) {
  const line = `[${nowStr()}] ${msg}`;
  if (DEBUG) console.error(line);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 200 * 1024) {
      try { fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
    }
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch {}
}

function notify(msg) {
  log('提示：' + msg.replace(/\n/g, ' '));
  if (NO_POPUP) return;
  try {
    const ps = "Add-Type -AssemblyName System.Windows.Forms; $ws = New-Object -ComObject WScript.Shell; $ws.Popup($env:PALM_ZH_MSG, 8, 'Palm 自动汉化', 64) | Out-Null";
    const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
      env: { ...process.env, PALM_ZH_MSG: msg },
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
  } catch {}
}

function withTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((res) => setTimeout(() => res(null), Math.max(1, ms))),
  ]);
}

// ---------- 译文缓存 ----------
let cache = new Map();
let cacheDirty = false;
let saveTimer = null;

function loadCache() {
  cache = new Map();
  const mergeFile = (file) => {
    try {
      if (!fs.existsSync(file)) return;
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) if (typeof v === 'string') cache.set(k, v);
      }
    } catch (e) {
      log('读取词库失败（' + path.basename(file) + '）：' + e.message);
    }
  };
  // 预置词库（随发布包分发，只读）：优先 zh-seed.json，否则读取 zh-seed/part-*.json
  if (fs.existsSync(SEED_FILE)) {
    mergeFile(SEED_FILE);
  } else if (fs.existsSync(SEED_DIR)) {
    try {
      for (const f of fs.readdirSync(SEED_DIR).filter((x) => /^part-.*\.json$/i.test(x)).sort()) {
        mergeFile(path.join(SEED_DIR, f));
      }
    } catch {}
  }
  // 用户自己的缓存（联网翻译新增内容后写回这里，优先于预置词库）
  mergeFile(CACHE_FILE);
}

function saveCache() {
  if (!cacheDirty) return;
  cacheDirty = false;
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    const obj = {};
    for (const [k, v] of cache) obj[k] = v;
    const tmp = CACHE_FILE + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, CACHE_FILE);
  } catch (e) {
    log('写入缓存失败：' + e.message);
  }
}

function scheduleSave() {
  cacheDirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveCache(); }, 800);
}

// ---------- 术语保护 ----------
const FIXED_TERMS = [
  ['Grand Theft Auto VI', 'GTA VI'],
  ['Grand Theft Auto V', 'GTA V'],
  ['Grand Theft Auto IV', 'GTA IV'],
  ['Vice City', '罪恶都市'],
  ['Leonida', '莱昂尼达'],
  ['Rich Presence', '状态显示'],
].sort((a, b) => b[0].length - a[0].length);

const KEEP_TERMS = [
  'GTA VI', 'GTA V', 'GTA IV', 'GTA V Enhanced', 'GTA Online', 'Rockstar Games', 'Rockstar Editor',
  'ScriptHookV', 'ScriptHookVDotNet', 'ScriptHook', 'OpenIV', 'ASI', 'LML', 'SHVDN', 'SHV', 'DLC',
  'Vodka', 'Vodka Continued', 'Vice City', 'Leonida', 'Vice', 'Vice City Beach', 'Vice Beach', 'VCPD',
  'VCPR', 'V-Rock', 'Wave 103', 'Flash FM', 'Fever 105', 'Radio Espantoso', 'Emotion 98.3', 'K-Chated',
  'BikeLifeVice', 'Duomp', 'DiVIne', 'Vise', 'VENOM', 'VICE', 'Leonida Keys', 'Grassrivers',
  'Port Gellhorn', 'Ambrosia', 'Mount Kalaga', 'Lake Leonida', 'Dawn FM', 'Waning Sands',
  'NPC', 'NPCs', 'FPS', 'UI', 'HUD', 'LOD', 'LODs', 'PBR', 'RTX', 'DLSS', 'FSR', 'ENB', 'ReShade',
  'Menyoo', 'Simple Trainer', 'Enhanced Native Trainer', 'Native Trainer', 'TrainerV', 'Ped', 'Peds',
  'Blip', 'Bips', 'Blips', 'Timecycle', 'Water.xml', 'Popcycle', 'Pathfinding', 'Handling',
  'Vehicle.meta', 'Peds.meta', 'Weapons.meta', 'ExplosionFx', 'World', 'Ymap', 'Ytyp', 'Ydd', 'Yft',
  'Ydr', 'Ybn', 'Ycd', 'Ymt', 'Xml', 'Meta', 'Mod', 'Mods', 'Modding', 'Modder', 'Mod Menu',
  'GitHub', 'Discord', 'YouTube', 'Patreon', 'Ko-fi', 'PayPal', 'Nexus', 'GTA5-Mods', 'GTA6Mods',
  'GTAHub', 'LibertyCity', 'ViceMods', 'Aviary', 'Steam', 'Epic', 'Windows', 'DirectX', 'Vulkan',
  'MSAA', 'TAA', 'SMAA', 'FXAA', 'FOV', 'DOF', 'HDR', 'FPS', 'GPU', 'CPU', 'RAM', 'SSD', 'HDD',
  'JSON', 'XML', 'INI', 'DLL', 'EXE', 'API', 'SDK', 'VR', 'AI', 'VRAM', '4K', '2K', '1080p', '1440p',
  'Ray Tracing', 'Path Tracing', 'Frame Generation', 'Upscaling', 'Shader', 'Shaders', 'Texture',
  'Textures', 'Model', 'Models', 'Animation', 'Animations', 'Ragdoll', 'Euphoria', 'Bullet',
  'RAGE', 'RAGE Engine', 'Rockstar Advanced Game Engine', 'Take-Two', 'Take-Two Interactive',
].sort((a, b) => b.length - a.length);

function replaceTermCI(src, term, replacer) {
  const lower = src.toLowerCase();
  const t = term.toLowerCase();
  let out = '';
  let i = 0;
  while (i < src.length) {
    const idx = lower.indexOf(t, i);
    if (idx < 0) { out += src.slice(i); break; }
    const end = idx + t.length;
    const prev = idx > 0 ? src[idx - 1] : '';
    const next = end < src.length ? src[end] : '';
    const prevLetter = prev && /[A-Za-z]/.test(prev);
    const nextLetter = next && /[A-Za-z]/.test(next);
    const last = term[term.length - 1];
    const keepLike = replacer.keepLike;
    let ok = !prevLetter;
    if (ok && nextLetter) {
      if (keepLike) {
        ok = !(last === last.toLowerCase() && /[A-Za-z]/.test(last) || next === next.toLowerCase());
      } else {
        ok = false;
      }
    }
    if (!ok) { out += src.slice(i, idx + 1); i = idx + 1; continue; }
    out += src.slice(i, idx) + replacer.make(src.slice(idx, end));
    i = end;
  }
  return out;
}

function protectGlossary(text) {
  let s = String(text || '');
  const values = [];
  const make = (matched) => { const i = values.length; values.push(matched); return `[[${i}]]`; };
  for (const [term, zh] of FIXED_TERMS) {
    if (!s.toLowerCase().includes(term.toLowerCase())) continue;
    s = replaceTermCI(s, term, { keepLike: false, make: () => zh });
  }
  for (const term of KEEP_TERMS) {
    if (!s.toLowerCase().includes(term.toLowerCase())) continue;
    s = replaceTermCI(s, term, { keepLike: true, make });
  }
  return { text: s, values };
}

function restoreGlossary(text, values) {
  if (!values || !values.length) return text;
  return String(text || '').replace(/\[\[\s*(\d+)\s*\]\]/g, (m, n) => {
    const i = Number(n);
    return i >= 0 && i < values.length ? values[i] : m;
  });
}

// ---------- 在线翻译引擎 ----------
const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

async function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(1, ms));
  try {
    return await fetch(url, { ...(opts || {}), signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

let bingToken = null;
async function getBingToken(force) {
  if (!force && bingToken && Date.now() - bingToken.at < 25 * 60 * 1000) return bingToken;
  const r = await fetchWithTimeout('https://www.bing.com/translator', {
    headers: { 'user-agent': UA_PC, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
  }, 8000);
  if (!r.ok) throw new Error('bing page ' + r.status);
  const html = await r.text();
  const ig = html.match(/IG:"([^"]+)"/);
  const iid = html.match(/data-iid="([^"]+)"/);
  const abuse = html.match(/params_AbusePreventionHelper\s*=\s*(\[[^\]]+\])/);
  if (!ig || !iid || !abuse) throw new Error('bing tokens missing');
  const arr = JSON.parse(abuse[1]);
  bingToken = { ig: ig[1], iid: iid[1], key: arr[0], tok: arr[1], at: Date.now() };
  return bingToken;
}

async function bingRaw(text) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const tok = await getBingToken(attempt > 0);
      const params = new URLSearchParams({
        isVertical: '1', IG: tok.ig, IID: tok.iid + '.1',
        fromLang: 'auto-detect', to: 'zh-Hans', text, token: tok.tok, key: String(tok.key),
      });
      const resp = await fetchWithTimeout('https://www.bing.com/ttranslatev3?' + params.toString(), {
        method: 'POST',
        headers: {
          'user-agent': UA_PC, 'content-type': 'application/x-www-form-urlencoded',
          referer: 'https://www.bing.com/translator', origin: 'https://www.bing.com',
        },
        body: params.toString(),
      }, 9000);
      const raw = await resp.text();
      let j;
      try { j = JSON.parse(raw); } catch { bingToken = null; await delay(500); continue; }
      const t = j && j[0] && j[0].translations && j[0].translations[0] && j[0].translations[0].text;
      if (typeof t === 'string' && t.trim()) return t.trim();
      bingToken = null;
      await delay(350);
    } catch {
      bingToken = null;
      await delay(450);
    }
  }
  return null;
}

function splitWords(line, maxLen) {
  const words = line.split(/\s+/).filter(Boolean);
  const parts = [];
  let cur = '';
  for (const w of words) {
    if (cur && cur.length + 1 + w.length > maxLen) { parts.push(cur); cur = w; }
    else cur = cur ? cur + ' ' + w : w;
  }
  if (cur) parts.push(cur);
  return parts;
}

async function bingText(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (t.length <= 900) return bingRaw(t);
  const lines = t.split('\n');
  const out = [];
  for (const line of lines) {
    if (!line.trim() || !/[A-Za-z]/.test(line)) { out.push(line); continue; }
    if (line.length <= 850) {
      const r = await bingRaw(line);
      if (!r) return null;
      out.push(r);
    } else {
      const tr = [];
      for (const p of splitWords(line, 850)) {
        const r = await bingRaw(p);
        if (!r) return null;
        tr.push(r);
      }
      out.push(tr.join(' '));
    }
  }
  return out.join('\n');
}

function splitBytes(text, maxBytes) {
  const pieces = [];
  let cur = '';
  let curBytes = 0;
  let lastBreak = 0;
  const flush = () => { if (cur) { pieces.push(cur); cur = ''; curBytes = 0; lastBreak = 0; } };
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (curBytes + b > maxBytes) {
      if (lastBreak > 0 && lastBreak < cur.length) {
        pieces.push(cur.slice(0, lastBreak));
        cur = cur.slice(lastBreak);
        curBytes = Buffer.byteLength(cur, 'utf8');
        lastBreak = 0;
      } else {
        flush();
      }
    }
    cur += ch;
    curBytes += b;
    if (' \t\n\r.,;:!?。，；：！？'.includes(ch)) lastBreak = cur.length;
  }
  flush();
  return pieces;
}

async function mymemory(text) {
  const out = [];
  for (const piece of splitBytes(String(text || '').trim(), 450)) {
    if (!piece.trim()) continue;
    try {
      const r = await fetchWithTimeout(
        'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(piece) + '&langpair=en%7Czh-CN',
        { headers: { 'user-agent': UA_PC } }, 8000);
      const j = await r.json();
      if (j.quotaFinished) return null;
      const t = j.responseData && j.responseData.translatedText;
      if (!t || /MYMEMORY WARNING/i.test(t)) return null;
      out.push(String(t).trim());
    } catch { return null; }
  }
  return out.join('');
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x([0-9a-fA-F]+);/g, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)));
}
const stripTags = (s) => decodeEntities(String(s || '').replace(/<[^>]+>/g, ''));

async function youdao(text) {
  const out = [];
  for (const piece of splitBytes(String(text || '').trim(), 800)) {
    if (!piece.trim()) continue;
    try {
      const r = await fetchWithTimeout('https://m.youdao.com/translate', {
        method: 'POST',
        headers: { 'user-agent': UA_MOBILE, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'inputtext=' + encodeURIComponent(piece) + '&type=AUTO',
      }, 9000);
      const html = await r.text();
      const start = html.indexOf('id="translateResult"');
      if (start < 0) return null;
      const after = html.slice(start);
      const end = after.indexOf('</ul>');
      if (end < 0) return null;
      const block = after.slice(0, end);
      const items = [];
      let rest = block;
      while (true) {
        const a = rest.indexOf('<li');
        if (a < 0) break;
        const afterLi = rest.slice(a);
        const gt = afterLi.indexOf('>');
        if (gt < 0) break;
        const content = afterLi.slice(gt + 1);
        const close = content.indexOf('</li>');
        if (close < 0) break;
        items.push(stripTags(content.slice(0, close)));
        rest = content.slice(close + 5);
      }
      if (!items.length) return null;
      out.push(items.join('\n'));
    } catch { return null; }
  }
  return out.join('\n');
}

async function translateOne(text, budgetMs) {
  const start = Date.now();
  const left = () => budgetMs - (Date.now() - start);
  let v = await withTimeout(bingText(text), Math.min(10000, Math.max(700, left())));
  if (v && v.trim()) return v.trim();
  if (left() > 800) {
    v = await withTimeout(mymemory(text), Math.min(8000, left()));
    if (v && v.trim()) return v.trim();
  }
  if (left() > 800) {
    v = await withTimeout(youdao(text), Math.min(8000, left()));
    if (v && v.trim()) return v.trim();
  }
  return null;
}

// ---------- 短文本批量翻译 ----------
function shouldTranslate(t) {
  const s = String(t == null ? '' : t).trim();
  if (!s || s.length > 24000) return false;
  let latin = 0, cjk = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) latin++;
    else if (c >= 0x4e00 && c <= 0x9fff) cjk++;
  }
  return latin > 0 && cjk * 4 < latin;
}

async function pool(items, workers, fn) {
  let next = 0;
  const runners = [];
  for (let w = 0; w < Math.min(workers, items.length); w++) {
    runners.push((async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        await fn(items[i], i);
      }
    })());
  }
  await Promise.all(runners);
}

const inflightShort = new Map();

async function translateShortBatch(texts, budgetMs) {
  const keys = [];
  const seen = new Set();
  for (const t of texts) {
    if (!shouldTranslate(t)) continue;
    const k = norm(t);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    keys.push(k);
  }
  const result = new Map();
  if (!keys.length) return result;
  const deadline = Date.now() + (budgetMs || SHORT_BUDGET);
  const items = [];
  for (const key of keys) {
    if (cache.has(key)) {
      const v = cache.get(key);
      if (typeof v === 'string' && v.trim()) result.set(key, v.trim());
      continue;
    }
    if (inflightShort.has(key)) {
      items.push({ key, pending: inflightShort.get(key) });
      continue;
    }
    let resolveFn;
    const pending = new Promise((r) => { resolveFn = r; });
    inflightShort.set(key, pending);
    items.push({ key, resolveFn });
  }
  const fresh = items.filter((it) => !it.pending);

  // 先把可以整批发送的单行文本按 850 字符分组
  const batches = [];
  let cur = [];
  let curLen = 0;
  for (const it of fresh) {
    const prot = protectGlossary(it.key);
    it.prot = prot.text;
    it.values = prot.values;
    it.answer = null;
    if (prot.text.includes('\n') || prot.text.length > 850) { it.solo = true; continue; }
    const n = prot.text.length;
    if (cur.length && curLen + 1 + n > 850) { batches.push(cur); cur = []; curLen = 0; }
    cur.push(it);
    curLen += n + (cur.length > 1 ? 1 : 0);
  }
  if (cur.length) batches.push(cur);

  await pool(batches, 4, async (batch) => {
    if (Date.now() > deadline) return;
    const joined = batch.map((it) => it.prot).join('\n');
    const raw = await withTimeout(bingRaw(joined), Math.min(10000, Math.max(800, deadline - Date.now())));
    if (raw) {
      const lines = raw.split('\n');
      if (lines.length === batch.length) {
        batch.forEach((it, i) => {
          const tr = restoreGlossary(lines[i].trim(), it.values);
          if (tr && tr.trim()) it.answer = tr.trim();
        });
        return;
      }
    }
    // 批量失败时逐条回退
    for (const it of batch) {
      if (it.answer || Date.now() > deadline) continue;
      const tr = await translateOne(it.prot, Math.min(6000, Math.max(800, deadline - Date.now())));
      if (tr) { const r = restoreGlossary(tr, it.values); if (r && r.trim()) it.answer = r.trim(); }
    }
  });

  // 多行或超长条目单独翻译
  const solos = fresh.filter((it) => it.solo || !it.answer);
  await pool(solos, 3, async (it) => {
    if (it.answer || Date.now() > deadline) return;
    const tr = await translateOne(it.prot, Math.min(8000, Math.max(800, deadline - Date.now())));
    if (tr) { const r = restoreGlossary(tr, it.values); if (r && r.trim()) it.answer = r.trim(); }
  });

  for (const it of fresh) {
    if (it.answer) {
      result.set(it.key, it.answer);
      cache.set(it.key, it.answer);
      scheduleSave();
    }
    if (it.resolveFn) it.resolveFn(it.answer || null);
    inflightShort.delete(it.key);
  }
  for (const it of items) {
    if (it.pending) {
      const v = await withTimeout(it.pending, Math.max(500, deadline - Date.now()));
      if (v && v.trim()) result.set(it.key, v.trim());
    }
  }
  return result;
}

// ---------- Markdown 翻译（保留结构） ----------
function hasLatin(s) { return /[A-Za-z]/.test(String(s || '')); }

function tokensIn(s) {
  const arr = [];
  const re = /\[\[\s*([PF])\s*(\d+)\s*\]\]/g;
  let m;
  while ((m = re.exec(String(s || '')))) arr.push(m[1] + m[2]);
  return arr.sort().join(',');
}

function restoreText(text, held) {
  return String(text || '').replace(/\[\[\s*([PF])\s*(\d+)\s*\]\]/g, (m, k, n) => {
    const i = Number(n);
    return i >= 0 && i < held.length ? held[i] : m;
  });
}

function protectInline(line, hold) {
  if (/^\s{0,3}\[[^\]]+\]:\s*\S+/.test(line)) return line;
  if (!hasLatin(line)) return line;
  let s = line;
  s = s.replace(/(`+)([^`]*?)\1/g, (m) => hold('P', m));
  s = s.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, (m) => hold('P', m));
  s = s.replace(/<!--[\s\S]*?-->/g, (m) => hold('P', m));
  s = s.replace(/<\/?[A-Za-z][^>\n]*>/g, (m) => hold('P', m));
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (m, label, url, title) => {
    const t = title || '';
    return `[${label}](${hold('P', url + t)})`;
  });
  s = s.replace(/https?:\/\/[^\s<>)\]]+/g, (m) => hold('P', m));
  return s;
}

function zhMarkdownPrepare(raw) {
  const text = String(raw || '').replace(/\r\n?/g, '\n');
  if (!text.trim() || !hasLatin(text)) return null;
  const held = [];
  const hold = (kind, original) => {
    const i = held.length;
    held.push(original);
    return `[[${kind}${i}]]`;
  };
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      const mark = fence[1][0];
      const minLen = fence[1].length;
      const buf = [line];
      i++;
      while (i < lines.length) {
        const cur = lines[i];
        buf.push(cur);
        i++;
        const close = cur.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
        if (close && close[1][0] === mark && close[1].length >= minLen) break;
      }
      out.push(hold('F', buf.join('\n')));
      continue;
    }
    if (/^( {4}|\t)\S/.test(line)) {
      out.push(hold('F', line));
      i++;
      continue;
    }
    out.push(protectInline(line, hold));
    i++;
  }

  const groups = [];
  let cur = [];
  const flush = () => { if (cur.length) { groups.push(cur); cur = []; } };
  for (const li of out) {
    const isBlank = !li.trim();
    const isFenceOnly = /^\[\[F\d+\]\]$/.test(li.trim());
    const noLatin = !hasLatin(li.replace(/\[\[[PF]\d+\]\]/g, ''));
    if (isBlank || isFenceOnly || noLatin) { flush(); continue; }
    const n = li.length;
    if (cur.length && cur.join('\n').length + 1 + n > 850) flush();
    cur.push(li);
  }
  flush();
  return { held, chunkTexts: groups.map((g) => g.join('\n')), raw: text };
}

async function translateMarkdown(raw, budgetMs) {
  const prep = zhMarkdownPrepare(raw);
  if (!prep) return raw;
  const { held, chunkTexts } = prep;
  if (!chunkTexts.length) return raw;
  const totalBudget = budgetMs || Math.min(90000, README_BUDGET_BASE + chunkTexts.length * 1800);
  const deadline = Date.now() + totalBudget;
  const results = new Array(chunkTexts.length).fill(null);

  // 先查缓存
  const miss = [];
  chunkTexts.forEach((chunk, idx) => {
    const key = chunk.trim();
    if (!key) { results[idx] = chunk; return; }
    if (cache.has(key)) {
      const v = cache.get(key);
      if (typeof v === 'string') { results[idx] = v; return; }
    }
    miss.push({ idx, key, chunk });
  });

  await pool(miss, 3, async (it) => {
    if (Date.now() > deadline - 800) return;
    const prot = protectGlossary(it.chunk);
    const tr = await translateOne(prot.text, Math.min(12000, Math.max(800, deadline - Date.now())));
    if (!tr) return;
    const restored = restoreGlossary(tr, prot.values);
    if (!restored || !restored.trim()) return;
    // 行数或占位符对不上就放弃该段，避免把文档结构弄坏
    const outLines = restored.split('\n');
    const inLines = it.chunk.split('\n');
    if (outLines.length !== inLines.length) return;
    for (let i = 0; i < inLines.length; i++) {
      if (tokensIn(inLines[i]) !== tokensIn(outLines[i])) return;
    }
    results[it.idx] = restored;
    cache.set(it.key, restored);
    scheduleSave();
  });

  const outLines = [];
  for (let idx = 0; idx < chunkTexts.length; idx++) {
    const orig = chunkTexts[idx];
    const tr = results[idx];
    if (tr == null) { outLines.push(...orig.split('\n')); continue; }
    const trLines = tr.split('\n');
    const origLines = orig.split('\n');
    if (trLines.length !== origLines.length) { outLines.push(...origLines); continue; }
    for (let j = 0; j < origLines.length; j++) {
      outLines.push(tokensIn(origLines[j]) === tokensIn(trLines[j]) ? trLines[j] : origLines[j]);
    }
  }
  return restoreText(outLines.join('\n'), held);
}

// ---------- IPC 响应翻译 ----------
function composeName(orig, dict) {
  if (typeof orig !== 'string') return orig;
  const zh = dict.get(norm(orig));
  if (!zh || zh === orig) return orig;
  return `${zh}（${orig}）`;
}

function collectModTexts(info, texts) {
  if (!info || typeof info !== 'object') return;
  if (typeof info.name === 'string') texts.push(info.name);
  if (typeof info.summary === 'string') texts.push(info.summary);
  for (const listName of ['runners', 'said']) {
    const list = info[listName];
    if (!Array.isArray(list)) continue;
    for (const w of list) {
      if (w && typeof w.quote === 'string') texts.push(w.quote);
    }
  }
}

function applyModFields(info, dict) {
  if (!info || typeof info !== 'object') return false;
  let changed = false;
  if (typeof info.name === 'string') {
    const n = composeName(info.name, dict);
    if (n !== info.name) { info.name = n; changed = true; }
  }
  if (typeof info.summary === 'string') {
    const s = dict.get(norm(info.summary));
    if (s && s !== info.summary) { info.summary = s; changed = true; }
  }
  for (const listName of ['runners', 'said']) {
    const list = info[listName];
    if (!Array.isArray(list)) continue;
    for (const w of list) {
      if (w && typeof w.quote === 'string') {
        const q = dict.get(norm(w.quote));
        if (q && q !== w.quote) { w.quote = q; changed = true; }
      }
    }
  }
  return changed;
}

const MOD_LIST_CMDS = new Set(['own_matches']);
const MOD_OBJ_CMDS = new Set(['add_link']);
const REVIEW_CMDS = new Set(['prepare', 'choose']);
const REC_CMDS = new Set(['install', 'set_keep', 'merge_mods', 'link_mod', 'set_source', 'adopt', 'adopt_base']);
const CATALOGUE_CMDS = new Set(['catalogue', 'catalogue_kept']);

function collectForCmd(cmd, obj, texts) {
  if (CATALOGUE_CMDS.has(cmd)) {
    if (!obj || !Array.isArray(obj.mods)) return;
    for (const mod of obj.mods) collectModTexts(mod, texts);
  } else if (cmd === 'installed') {
    if (!Array.isArray(obj)) return;
    for (const it of obj) {
      if (it && it.record) collectModTexts(it.record.info, texts);
      if (it && Array.isArray(it.runners)) for (const r of it.runners) if (r && typeof r.quote === 'string') texts.push(r.quote);
    }
  } else if (MOD_LIST_CMDS.has(cmd)) {
    if (!Array.isArray(obj)) return;
    for (const m of obj) collectModTexts(m, texts);
  } else if (MOD_OBJ_CMDS.has(cmd)) {
    collectModTexts(obj, texts);
  } else if (cmd === 'game_mods') {
    if (!Array.isArray(obj)) return;
    for (const m of obj) if (m && m.listed) collectModTexts(m.listed, texts);
  } else if (REVIEW_CMDS.has(cmd)) {
    if (obj && obj.info) collectModTexts(obj.info, texts);
  } else if (REC_CMDS.has(cmd)) {
    if (obj && obj.info) collectModTexts(obj.info, texts);
    if (obj && obj.updateFrom) collectModTexts(obj.updateFrom, texts);
  }
}

function applyForCmd(cmd, obj, dict) {
  let changed = false;
  if (CATALOGUE_CMDS.has(cmd)) {
    for (const mod of obj.mods) if (applyModFields(mod, dict)) changed = true;
  } else if (cmd === 'installed') {
    for (const it of obj) {
      if (it && it.record && applyModFields(it.record.info, dict)) changed = true;
      if (it && Array.isArray(it.runners)) {
        for (const r of it.runners) {
          if (r && typeof r.quote === 'string') {
            const q = dict.get(norm(r.quote));
            if (q && q !== r.quote) { r.quote = q; changed = true; }
          }
        }
      }
    }
  } else if (MOD_LIST_CMDS.has(cmd)) {
    for (const m of obj) if (applyModFields(m, dict)) changed = true;
  } else if (MOD_OBJ_CMDS.has(cmd)) {
    if (applyModFields(obj, dict)) changed = true;
  } else if (cmd === 'game_mods') {
    for (const m of obj) if (m && m.listed && applyModFields(m.listed, dict)) changed = true;
  } else if (REVIEW_CMDS.has(cmd)) {
    if (obj && obj.info && applyModFields(obj.info, dict)) changed = true;
  } else if (REC_CMDS.has(cmd)) {
    if (obj && obj.info && applyModFields(obj.info, dict)) changed = true;
    if (obj && obj.updateFrom && applyModFields(obj.updateFrom, dict)) changed = true;
  }
  return changed;
}

const SHORT_CMDS = new Set([
  ...CATALOGUE_CMDS, 'installed', ...MOD_LIST_CMDS, ...MOD_OBJ_CMDS, 'game_mods',
  ...REVIEW_CMDS, ...REC_CMDS,
]);

// ---------- 模组包（packs_list / pack_open / packs_mine / packs_here） ----------
const PACK_CMDS = new Set(['packs_list', 'packs_mine', 'packs_here', 'pack_open']);
const PACK_BUDGET = Number(process.env.PALM_ZH_PACK_BUDGET || 12000);

function isPackLike(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  if (typeof node.name !== 'string') return false;
  if (typeof node.about === 'string' || typeof node.description === 'string') return true;
  if (typeof node.creator === 'string') return true;
  if (typeof node.id === 'string' && /^[A-Za-z]-/.test(node.id)) return true;
  if (Array.isArray(node.mods) || Array.isArray(node.history)) return true;
  return false;
}

function findPackObjects(node, out, depth) {
  if (!node || typeof node !== 'object' || depth > 6) return;
  if (Array.isArray(node)) {
    for (const item of node) findPackObjects(item, out, depth + 1);
    return;
  }
  if (isPackLike(node)) {
    out.push(node);
    return;
  }
  for (const k of Object.keys(node)) {
    if (k === 'mods' || k === 'steps' || k === 'faces') continue;
    const v = node[k];
    if (v && typeof v === 'object') findPackObjects(v, out, depth + 1);
  }
}

function collectPackTexts(packs, texts) {
  for (const p of packs) {
    if (typeof p.name === 'string') texts.push(p.name);
    for (const k of ['about', 'description']) {
      if (typeof p[k] === 'string') texts.push(p[k]);
    }
    if (Array.isArray(p.mods)) {
      for (const m of p.mods) if (m && typeof m.name === 'string') texts.push(m.name);
    }
    if (Array.isArray(p.history)) {
      for (const h of p.history) {
        const ch = h && h.changes;
        if (!ch || typeof ch !== 'object') continue;
        for (const k of ['added', 'removed', 'changed', 'info']) {
          if (!Array.isArray(ch[k])) continue;
          for (const s of ch[k]) if (typeof s === 'string') texts.push(s);
        }
      }
    }
  }
}

function applyPackTexts(packs, dict) {
  let changed = false;
  const plain = (s) => {
    if (typeof s !== 'string') return s;
    const zh = dict.get(norm(s));
    if (!zh || zh === s) return s;
    changed = true;
    return zh;
  };
  const named = (s) => {
    if (typeof s !== 'string') return s;
    const zh = composeName(s, dict);
    if (zh !== s) changed = true;
    return zh;
  };
  for (const p of packs) {
    if (typeof p.name === 'string') p.name = named(p.name);
    for (const k of ['about', 'description']) {
      if (typeof p[k] === 'string') p[k] = plain(p[k]);
    }
    if (Array.isArray(p.mods)) {
      for (const m of p.mods) if (m && typeof m.name === 'string') m.name = named(m.name);
    }
    if (Array.isArray(p.history)) {
      for (const h of p.history) {
        const ch = h && h.changes;
        if (!ch || typeof ch !== 'object') continue;
        for (const k of ['added', 'removed', 'changed']) {
          if (Array.isArray(ch[k])) ch[k] = ch[k].map(named);
        }
        if (Array.isArray(ch.info)) ch.info = ch.info.map(plain);
      }
    }
  }
  return changed;
}

async function applyPackNotes(packs, budgetMs) {
  let changed = false;
  const deadline = Date.now() + (budgetMs || 10000);
  for (const p of packs) {
    if (!Array.isArray(p.history)) continue;
    for (const h of p.history) {
      if (!h || typeof h.note !== 'string' || !h.note.trim() || !shouldTranslate(h.note)) continue;
      const remain = deadline - Date.now();
      if (remain < 1200) return changed;
      const zh = await translateMarkdown(h.note, Math.min(remain, 12000));
      if (zh && zh !== h.note) { h.note = zh; changed = true; }
    }
  }
  return changed;
}

async function transformPackCommand(cmd, raw) {
  let obj;
  try { obj = JSON.parse(raw); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const found = [];
  findPackObjects(obj, found, 0);
  const packs = [...new Set(found)];
  if (!packs.length) return null;
  const texts = [];
  collectPackTexts(packs, texts);
  let changed = false;
  if (texts.length) {
    const dict = await translateShortBatch(texts, PACK_BUDGET);
    if (dict.size && applyPackTexts(packs, dict)) changed = true;
  }
  if (await applyPackNotes(packs)) changed = true;
  return changed ? JSON.stringify(obj) : null;
}

async function transformCommand(cmd, raw) {
  if (cmd === 'readme') {
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (typeof parsed === 'string') {
      const zh = await translateMarkdown(parsed);
      return zh === parsed ? null : JSON.stringify(zh);
    }
    if (parsed !== null) return null; // 不是文本，原样放行
    const zh = await translateMarkdown(raw);
    return zh === raw ? null : zh;
  }
  if (cmd === 'releases') {
    let arr;
    try { arr = JSON.parse(raw); } catch { return null; }
    if (!Array.isArray(arr)) return null;
    let changed = false;
    const start = Date.now();
    const totalBudget = 14000;
    for (let i = 0; i < Math.min(arr.length, 4); i++) {
      const rel = arr[i];
      if (!rel || typeof rel.notes !== 'string' || !rel.notes.trim()) continue;
      const remain = totalBudget - (Date.now() - start);
      if (remain < 1500) break;
      const zh = await translateMarkdown(rel.notes, remain);
      if (zh && zh !== rel.notes) { rel.notes = zh; changed = true; }
    }
    return changed ? JSON.stringify(arr) : null;
  }
  if (PACK_CMDS.has(cmd)) return transformPackCommand(cmd, raw);
  if (!SHORT_CMDS.has(cmd)) return null;
  let obj;
  try { obj = JSON.parse(raw); } catch { return null; }
  if (!obj) return null;
  const texts = [];
  collectForCmd(cmd, obj, texts);
  if (!texts.length) return null;
  const dict = await translateShortBatch(texts, SHORT_BUDGET);
  if (!dict.size) return null;
  return applyForCmd(cmd, obj, dict) ? JSON.stringify(obj) : null;
}

// ---------- CDP 连接与拦截 ----------
async function waitForPage(port, timeoutMs, isAborted) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (isAborted()) return null;
    try {
      const r = await withTimeout(fetchWithTimeout(`http://127.0.0.1:${port}/json`, {}, 1000).then((x) => x.json()), 1400);
      if (Array.isArray(r)) {
        const pages = r.filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools'));
        const ready = pages.find((t) => /^https?:\/\/(tauri\.)?localhost/i.test(String(t.url || '')))
          || pages.find((t) => t.url && !String(t.url).startsWith('about:blank'));
        if (ready) return ready;
      }
    } catch {}
    await delay(80);
  }
  return null;
}

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(39333));
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function runSession(exe, port) {
  return new Promise((resolve) => {
    const child = spawn(exe, [], {
      cwd: path.dirname(exe),
      env: {
        ...process.env,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`,
      },
      stdio: 'ignore',
    });
    let childExited = false;
    let ws = null;
    let settled = false;
    let attached = false;
    let pausedCount = 0;
    const pending = new Map();
    let nextId = 1;

    const closeWs = () => {
      const old = ws;
      ws = null;
      for (const { reject, timer } of pending.values()) { clearTimeout(timer); try { reject(new Error('closed')); } catch {} }
      pending.clear();
      if (old) { try { old.close(); } catch {} }
    };

    const finish = (reason) => {
      if (settled) return;
      settled = true;
      closeWs();
      resolve({ child, reason, attached, childExited });
    };

    child.on('exit', () => {
      childExited = true;
      setTimeout(() => finish('app-exit'), 500);
    });
    child.on('error', (e) => { log('启动 Palm 失败：' + e.message); finish('spawn-error'); });

    const send = (method, params, timeoutMs = 15000) => new Promise((resolveSend, rejectSend) => {
      if (!ws || ws.readyState !== 1) { rejectSend(new Error('ws not open')); return; }
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); rejectSend(new Error('cdp timeout: ' + method)); }, timeoutMs);
      pending.set(id, { resolve: resolveSend, reject: rejectSend, timer });
      try {
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      } catch (e) { clearTimeout(timer); pending.delete(id); rejectSend(e); }
    });

    const sendSafe = (method, params, timeoutMs) => send(method, params, timeoutMs).catch(() => null);
    const continueReq = (requestId) => { sendSafe('Fetch.continueRequest', { requestId }, 5000); };

    const handlePaused = async (p) => {
      const requestId = p.requestId;
      try {
        if (p.responseStatusCode === undefined || p.responseStatusCode === null) { continueReq(requestId); return; }
        if (p.request && p.request.method === 'OPTIONS') { continueReq(requestId); return; }
        let cmd = '';
        try { cmd = new URL(p.request.url).pathname.replace(/^\/+/, '').split('/')[0]; } catch {}
        if (!(cmd === 'readme' || cmd === 'releases' || SHORT_CMDS.has(cmd) || PACK_CMDS.has(cmd))) { continueReq(requestId); return; }
        const bodyRes = await send('Fetch.getResponseBody', { requestId }, 15000);
        if (!bodyRes || !bodyRes.result || typeof bodyRes.result.body !== 'string') { continueReq(requestId); return; }
        const buf = Buffer.from(bodyRes.result.body, bodyRes.result.base64Encoded ? 'base64' : 'utf8');
        const raw = buf.toString('utf8');
        let out = null;
        try { out = await transformCommand(cmd, raw); } catch (e) { if (DEBUG) console.error('transform', cmd, e); }
        if (DEBUG) console.error('[ipc]', cmd, raw.length, '->', out ? out.length : 'unchanged', raw.slice(0, 160).replace(/\n/g, ' '));
        if (out == null || out === raw) { continueReq(requestId); return; }
        const headers = (p.responseHeaders || []).filter((h) => !/^(content-length|content-encoding|transfer-encoding)$/i.test(h.name));
        const res = await send('Fetch.fulfillRequest', {
          requestId,
          responseCode: p.responseStatusCode || 200,
          responseHeaders: headers,
          body: Buffer.from(out, 'utf8').toString('base64'),
        }, 20000);
        if (!res || res.error) {
          if (DEBUG) console.error('fulfill failed', cmd, res && res.error);
          continueReq(requestId);
        }
      } catch (e) {
        if (DEBUG) console.error('paused error', e && e.message);
        continueReq(requestId);
      }
    };

    // 连接到页面目标并启用 Fetch 拦截，成功返回 true
    const attach = (page) => new Promise((resolveAttach) => {
      let localWs;
      try { localWs = new WebSocket(page.webSocketDebuggerUrl); } catch { resolveAttach(false); return; }
      let opened = false;
      const fail = () => { if (!opened) { opened = true; resolveAttach(false); } };
      localWs.onerror = () => fail();
      localWs.onclose = () => {
        if (ws === localWs) {
          ws = null;
          for (const { reject, timer } of pending.values()) { clearTimeout(timer); try { reject(new Error('closed')); } catch {} }
          pending.clear();
        }
        fail();
      };
      localWs.onopen = async () => {
        if (settled) { try { localWs.close(); } catch {} fail(); return; }
        ws = localWs;
        localWs.onmessage = (ev) => {
          let msg;
          try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
          if (msg.id && pending.has(msg.id)) {
            const { resolve: res, reject: rej, timer } = pending.get(msg.id);
            clearTimeout(timer);
            pending.delete(msg.id);
            if (msg.error) rej(new Error(msg.error.message || 'cdp error')); else res(msg);
            return;
          }
          if (msg.method === 'Fetch.requestPaused') {
            pausedCount++;
            handlePaused(msg.params).catch(() => continueReq(msg.params.requestId));
          }
        };
        try {
          await send('Page.enable', {}, 5000);
          await send('Fetch.enable', { patterns: [{ urlPattern: '*ipc.localhost/*', requestStage: 'Response' }] }, 5000);
          if (DEBUG) console.error('[cdp] Fetch.enable ok, href=', await evalHref());
          if (opened) { try { localWs.close(); } catch {} return; }
          opened = true;
          resolveAttach(true);
        } catch { fail(); }
      };
    });

    const evalHref = async () => {
      const r = await sendSafe('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, 4000);
      return r && r.result && r.result.result ? String(r.result.result.value || '') : '';
    };

    const waitDisconnected = () => new Promise((r) => {
      const iv = setInterval(() => {
        if (settled || childExited || !ws || ws.readyState !== 1) { clearInterval(iv); r(); }
      }, 250);
    });

    (async () => {
      const page = await waitForPage(port, 20000, () => childExited || settled);
      if (!page) { finish('no-cdp'); return; }
      const ok = await attach(page);
      if (!ok) { finish('ws-error'); return; }
      if (settled) return;
      attached = true;
      log('已连接 Palm 界面，开始自动汉化');

      // 连上时如果页面已经加载完，重载一次确保启动阶段的数据请求都经过拦截；
      // 如果页面还在 about:blank 加载中，就让它自然加载（拦截已提前开启），3.5 秒内没有任何拦截记录再补一次重载。
      const href = await evalHref();
      if (/^https?:\/\/(tauri\.)?localhost/i.test(href)) {
        sendSafe('Page.reload', { ignoreCache: false }, 5000);
      } else {
        setTimeout(() => {
          if (!settled && !childExited && pausedCount === 0 && ws && ws.readyState === 1) {
            sendSafe('Page.reload', { ignoreCache: false }, 5000);
          }
        }, 3500);
      }

      // Palm 还开着的时候连接断了（页面重载、WebView 目标重建等），自动重连而不是退出
      while (!settled && !childExited) {
        await waitDisconnected();
        if (settled || childExited) break;
        closeWs();
        let reattached = false;
        for (let i = 0; i < 8 && !settled && !childExited; i++) {
          await delay(500);
          const pg = await waitForPage(port, 2500, () => childExited || settled);
          if (!pg) continue;
          if (await attach(pg)) { reattached = true; break; }
        }
        if (!reattached) { finish('ws-error'); return; }
        log('已重新连接 Palm 界面');
        sendSafe('Page.reload', { ignoreCache: false }, 5000);
      }
    })();
  });
}

// ---------- 进程与更新检测 ----------
function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(p);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

function fileVersion(p) {
  try {
    const safe = String(p).replace(/'/g, "''");
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${safe}').VersionInfo.ProductVersion`], {
      windowsHide: true, timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
    return out || '';
  } catch { return ''; }
}

async function exeInfo(p) {
  const st = fs.statSync(p);
  const sha256 = await sha256File(p);
  return { exe: p, sha256, size: st.size, mtimeMs: st.mtimeMs, version: fileVersion(p) };
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
}

function writeState(state) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch {}
}

function processList() {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='palm.exe'\" | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.ExecutablePath }"
    ], { windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (!out) return [];
    return out.split(/\r?\n/).map((line) => {
      const [pid, ...rest] = line.split('|');
      return { pid: Number(pid), path: rest.join('|') };
    }).filter((x) => x.pid > 0);
  } catch { return []; }
}

function killPalmProcesses() {
  try {
    execFileSync('taskkill.exe', ['/IM', 'palm.exe', '/T', '/F'], { windowsHide: true, timeout: 8000, stdio: 'ignore' });
  } catch {}
}

function acquireLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      if (info && info.pid && info.pid !== process.pid) {
        let alive = false;
        try { process.kill(info.pid, 0); alive = true; } catch (e) { alive = e && e.code === 'EPERM'; }
        if (alive) return false;
      }
    }
  } catch {}
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }), 'utf8');
  } catch {}
  return true;
}

function releaseLock() {
  try {
    const info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (info && info.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

// ---------- 主流程 ----------
async function main() {
  loadCache();
  if (!acquireLock()) {
    if (DEBUG) console.error('已有启动脚本在运行，退出');
    process.exit(0);
  }
  const cleanup = () => { saveCache(); releaseLock(); };
  process.on('exit', cleanup);
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });

  if (!PALM_EXE || !fs.existsSync(PALM_EXE)) {
    notify('找不到官方 Palm 程序（palm.exe）。\n请先运行“安装汉化.bat”自动定位，或在 palm-path.txt 里填写 palm.exe 的完整路径。');
    process.exit(1);
  }

  const state = readState();
  const cur = await exeInfo(PALM_EXE);
  if (state && state.sha256 && state.sha256 !== cur.sha256) {
    const oldV = state.version || '旧版本';
    const newV = cur.version || '新版本';
    log(`检测到 Palm 已更新：${oldV} -> ${newV}（${state.sha256.slice(0, 8)} -> ${cur.sha256.slice(0, 8)}）`);
    notify(`检测到 Palm 已更新：${oldV} → ${newV}\n中文汉化已自动适配新版，无需重新安装汉化。`);
  } else if (!state) {
    log(`首次运行，记录当前版本：${cur.version || '未知版本'}`);
  }
  writeState({ ...cur, lastRunAt: new Date().toISOString() });

  const running = processList();
  if (running.length) {
    notify('检测到 Palm 已在运行。\n请先关闭当前 Palm，再从桌面快捷方式重新打开，才能启用自动汉化。');
    log('Palm 已在运行，退出');
    process.exit(0);
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    const before = await exeInfo(PALM_EXE);
    const port = await freePort();
    log(`启动 Palm（第 ${attempt} 次），调试端口 ${port}`);
    const { child, reason, attached, childExited } = await runSession(PALM_EXE, port);
    saveCache();

    if (reason === 'spawn-error' || !childExited) {
      // 我们自己启动的 Palm 还在运行（只是连接断开且重连失败），不要误杀它
      log(`脚本退出：${reason}${attached ? '' : '，未连接界面'}`);
      break;
    }

    const after = await exeInfo(PALM_EXE);
    if (after.sha256 !== before.sha256 || after.sha256 !== cur.sha256) {
      const newV = after.version || '新版本';
      log(`运行期间检测到 Palm 更新到 ${newV}，将重新以汉化方式启动`);
      notify(`Palm 已自动更新到 ${newV}\n正在重新打开并启用中文汉化…`);
      writeState({ ...after, lastRunAt: new Date().toISOString() });
      cur.sha256 = after.sha256;
      cur.version = after.version;
    } else {
      log(`本次会话结束（${reason}${attached ? '' : '，未连接界面'}）`);
    }

    await delay(1500);
    // 更新器可能在旧进程退出后自己拉起了一个没带调试端口的新 Palm，关掉它并用本脚本重新启动
    const left = processList();
    if (left.length) {
      if (attempt < 3) {
        log('检测到新的 Palm 进程（可能由更新器启动），关闭后重新以汉化方式启动');
        killPalmProcesses();
        await delay(1200);
        continue;
      }
      log('多次重试后仍有 Palm 进程在运行，停止');
    }
    break;
  }
  saveCache();
  releaseLock();
  process.exit(0);
}

if (require.main === module) {
  main().catch((e) => {
    log('脚本异常：' + (e && e.stack ? e.stack : e));
    saveCache();
    releaseLock();
    process.exit(1);
  });
}

module.exports = {
  translateMarkdown,
  translateShortBatch,
  transformCommand,
  norm,
  loadCache,
  saveCache,
  getCache: () => cache,
  composeName,
  protectGlossary,
  restoreGlossary,
  zhMarkdownPrepare,
  getPalmExe: () => PALM_EXE,
};
