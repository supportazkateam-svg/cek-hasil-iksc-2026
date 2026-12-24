const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const RL_WINDOW_SECONDS = 60;
const RL_MAX_REQUESTS = 60;
const LOCAL_RL_MAX_ENTRIES = 5000;
const VALID_MODES = new Set(['nama', 'sekolah', 'id']);
const VALID_STATUSES = new Set(['semua', 'medali', 'gold', 'silver', 'bronze', 'participant']);
const TIER_RANK = { gold: 4, silver: 3, bronze: 2, participant: 1 };
const DEFAULT_CLOSE_AT_ISO = '2026-12-31T23:59:59+07:00';

let cachedData = null;
let cachedIdIndex = null;
let redis = null;
const localRateLimits = new Map();

// Redis is optional locally, but recommended in production for global rate limiting.
try {
  const { Redis } = require('@upstash/redis');
  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    redis = Redis.fromEnv();
  }
} catch (_) {
  // Keep local development dependency-free; requests are still validated and capped.
}

function getSwitchStatus() {
  if (process.env.STATUS_RILIS !== undefined) return /^(true|1)$/i.test(process.env.STATUS_RILIS);

  // config.json is a local-development fallback only. Production should set STATUS_RILIS.
  try {
    return Boolean(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')).is_active);
  } catch (_) {
    return false;
  }
}

function getCloseAtIso() {
  const envClose = String(process.env.SEARCH_CLOSE_AT || '').trim();
  if (envClose && Number.isFinite(Date.parse(envClose))) {
    return envClose;
  }
  return DEFAULT_CLOSE_AT_ISO;
}

function isSearchClosed() {
  const closeAtMs = Date.parse(getCloseAtIso());
  return Number.isFinite(closeAtMs) && Date.now() > closeAtMs;
}

function secureEqual(input, secret) {
  if (!secret || !input) return false;
  const inputBuffer = Buffer.from(String(input));
  const secretBuffer = Buffer.from(String(secret));
  return inputBuffer.length === secretBuffer.length && crypto.timingSafeEqual(inputBuffer, secretBuffer);
}

function isTesting(req) {
  // Prefer a header so the secret does not become part of browser history or referrer logs.
  const suppliedKey = req.headers['x-test-key'] || '';
  return secureEqual(suppliedKey, process.env.TEST_KEY);
}

function toRecords(parsed) {
  const records = Array.isArray(parsed) ? parsed : parsed.data;
  return Array.isArray(records) ? records : [];
}

function readJson(fileName) {
  try {
    // Keep these paths literal. Vercel's Node File Trace can then include all
    // JSON files in the serverless bundle instead of treating them as dynamic I/O.
    if (fileName === 'peserta-kelas1.json') return toRecords(require('../data/peserta-kelas1.json'));
    if (fileName === 'peserta-kelas2.json') return toRecords(require('../data/peserta-kelas2.json'));
    if (fileName === 'peserta-kelas3.json') return toRecords(require('../data/peserta-kelas3.json'));
    if (fileName === 'peserta-kelas4.json') return toRecords(require('../data/peserta-kelas4.json'));
    if (fileName === 'peserta-kelas5.json') return toRecords(require('../data/peserta-kelas5.json'));
    if (fileName === 'peserta-kelas6.json') return toRecords(require('../data/peserta-kelas6.json'));
    throw new Error(`Nama berkas data tidak diizinkan: ${fileName}`);
  } catch (error) {
    // Retain a filesystem fallback for local runners and unusual Vercel layouts.
    try {
      const filePath = path.join(__dirname, '..', 'data', fileName);
      return toRecords(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    } catch (fallbackError) {
      console.error(`[Data Error] ${fileName}: ${error.message} | Fallback: ${fallbackError.message}`);
      return [];
    }
  }
}

function readJsonFile(filePath) {
  try {
    return toRecords(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch (error) {
    console.error(`[Data Error] ${path.basename(filePath)}: ${error.message}`);
    return [];
  }
}

function normalizeText(value) {
  return String(value ?? '')
    .toLocaleLowerCase('id-ID')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
    .replace(/['’‘`"“”]/g, '')
    .replace(/[.,/#!$%^&*;:{}=\-_~()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getTier(status) {
  const normalized = String(status || '').toUpperCase();
  if (normalized.includes('GOLD')) return 'gold';
  if (normalized.includes('SILVER')) return 'silver';
  if (normalized.includes('BRONZE')) return 'bronze';
  return 'participant';
}

function loadPesertaData() {
  if (cachedData) return { records: cachedData, idIndex: cachedIdIndex };

  const root = path.join(__dirname, '..');
  const ikscRecords = [
    ...readJson('peserta-kelas1.json'),
    ...readJson('peserta-kelas2.json'),
    ...readJson('peserta-kelas3.json'),
    ...readJson('peserta-kelas4.json'),
    ...readJson('peserta-kelas5.json'),
    ...readJson('peserta-kelas6.json')
  ];

  // A legacy KSNR file exists in this repository, but it must never be presented
  // as IKSC results. It can be enabled explicitly for local migration checks only.
  const rawRecords = ikscRecords.length > 0
    ? ikscRecords
    : (process.env.ALLOW_LEGACY_DATA === 'true'
      ? readJsonFile(path.join(root, 'api', 'peserta.json'))
      : []);

  // Pre-normalize, pre-sort, and index by ID once per cold start for fast low-CPU searches.
  const prepared = rawRecords.map((record) => {
    const tier = getTier(record.status);
    return {
      normNama: normalizeText(record.nama),
      normSekolah: normalizeText(record.sekolah),
      normId: normalizeText(record.id_peserta),
      tier,
      rank: TIER_RANK[tier] || 1,
      namaSort: String(record.nama || ''),
      publicData: {
        no: record.no,
        nama: record.nama,
        id_peserta: record.id_peserta,
        kelas: record.kelas,
        sekolah: record.sekolah,
        status: record.status,
        tier,
        is_winner: tier !== 'participant'
      }
    };
  }).sort((a, b) => (b.rank - a.rank) || a.namaSort.localeCompare(b.namaSort, 'id-ID'));

  const idIndex = new Map();
  for (const item of prepared) {
    if (!item.normId) continue;
    const bucket = idIndex.get(item.normId);
    if (bucket) {
      bucket.push(item);
    } else {
      idIndex.set(item.normId, [item]);
    }
  }

  cachedData = prepared;
  cachedIdIndex = idIndex;
  return { records: cachedData, idIndex: cachedIdIndex };
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  return (Array.isArray(forwarded) ? forwarded[0] : String(forwarded || '').split(',')[0]).trim() || 'unknown';
}

function checkLocalRateLimit(ip) {
  const now = Date.now();
  const windowMs = RL_WINDOW_SECONDS * 1000;

  if (localRateLimits.size >= LOCAL_RL_MAX_ENTRIES) {
    for (const [key, entry] of localRateLimits.entries()) {
      if (now - entry.startedAt >= windowMs) {
        localRateLimits.delete(key);
      }
    }
    if (localRateLimits.size >= LOCAL_RL_MAX_ENTRIES) {
      localRateLimits.clear();
    }
  }

  const state = localRateLimits.get(ip);
  if (!state || now - state.startedAt >= windowMs) {
    localRateLimits.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  state.count += 1;
  return state.count <= RL_MAX_REQUESTS;
}

async function isWithinRateLimit(ip) {
  if (!redis) {
    return checkLocalRateLimit(ip);
  }
  let timeoutId;
  try {
    const key = `iksc:search:${ip}`;
    const redisCheck = (async () => {
      const count = await redis.incr(key);
      if (count === 1) await redis.expire(key, RL_WINDOW_SECONDS);
      return count <= RL_MAX_REQUESTS;
    })();
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('Redis timeout')), 1200);
    });
    return await Promise.race([redisCheck, timeout]);
  } catch (error) {
    // Fail-open to local rate limit if Redis is slow, unavailable, or misconfigured.
    console.error(`[Rate Limit Error] ${error.message}`);
    return checkLocalRateLimit(ip);
  } finally {
    clearTimeout(timeoutId);
  }
}

function matchesStatus(item, status) {
  if (status === 'semua') return true;
  if (status === 'medali') return item.tier !== 'participant';
  return item.tier === status;
}

function formatWibTime() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second} WIB`;
}

function getSearchSource(query) {
  return String(query.source || '').toLowerCase() === 'cert_modal' ? 'Modal E-Sertifikat' : 'Menu Cari Hasil';
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return res.status(405).json({ success: false, message: 'Hanya metode GET yang didukung.' });
  }

  try {
    const startedAt = Date.now();
    const query = req.query || {};
    const mode = String(query.mode || 'nama').toLowerCase();
    const status = String(query.status || 'semua').toLowerCase();
    const source = getSearchSource(query);
    const testing = isTesting(req);
    const active = getSwitchStatus();
    const closed = isSearchClosed();
    const closeAtIso = getCloseAtIso();
    const effectiveActive = active && !closed;

    if (query.check_status === 'true') {
      if (effectiveActive || testing) {
        loadPesertaData();
      }
      return res.status(200).json({
        success: true,
        is_active: effectiveActive,
        is_closed: closed,
        close_at: closeAtIso,
        is_test_mode: testing
      });
    }
    if (closed && !testing) {
      console.warn(`[IKSC Closed | ${formatWibTime()}] Akses ditolak (layanan pencarian sudah ditutup) | mode=${mode} | sumber=${source}`);
      return res.status(403).json({
        success: false,
        status: 'closed',
        message: 'Layanan pencarian hasil IKSC 2026 telah resmi ditutup per 31 Desember 2026 pukul 23.59 WIB.'
      });
    }
    if (!active && !testing) {
      console.warn(`[IKSC Blocked | ${formatWibTime()}] Akses ditolak (pengumuman masih terkunci) | mode=${mode} | sumber=${source}`);
      return res.status(403).json({ success: false, status: 'locked', message: 'Pengumuman belum dibuka.' });
    }
    if (!testing && !(await isWithinRateLimit(getClientIp(req)))) {
      console.warn(`[IKSC Rate Limit | ${formatWibTime()}] Pengunjung terkena batas pencarian (429) | mode=${mode} | sumber=${source}`);
      return res.status(429).json({ success: false, status: 'rate_limited', message: 'Terlalu banyak pencarian. Silakan coba lagi satu menit lagi.' });
    }
    if (!VALID_MODES.has(mode) || !VALID_STATUSES.has(status)) {
      console.warn(`[IKSC Invalid | ${formatWibTime()}] Parameter tidak valid | mode=${mode} | status=${status} | sumber=${source}`);
      return res.status(400).json({ success: false, message: 'Parameter pencarian tidak valid.' });
    }

    const rawQuery = String(query.q || '').trim();
    const normalizedQuery = normalizeText(rawQuery);
    if (normalizedQuery.length < 3) {
      console.warn(`[IKSC Invalid | ${formatWibTime()}] Kata kunci terlalu pendek: "${rawQuery}" | mode=${mode} | sumber=${source}`);
      return res.status(400).json({ success: false, status: 'invalid_query', message: 'Masukkan minimal 3 karakter yang valid.' });
    }

    const { records, idIndex } = loadPesertaData();
    if (!records.length) {
      console.error(`[IKSC Error | ${formatWibTime()}] Data peserta kosong di server.`);
      return res.status(503).json({ success: false, status: 'data_unavailable', message: 'Data hasil belum tersedia di server.' });
    }

    let matches;
    if (mode === 'id') {
      const candidates = idIndex.get(normalizedQuery) || [];
      matches = status === 'semua' ? candidates : candidates.filter((item) => matchesStatus(item, status));
    } else {
      const fieldKey = mode === 'sekolah' ? 'normSekolah' : 'normNama';
      matches = records.filter((item) => item[fieldKey].includes(normalizedQuery) && matchesStatus(item, status));
    }

    const isExportMedalis = mode === 'sekolah' && String(query.export || '').toLowerCase() === 'medalis';
    if (isExportMedalis) {
      const getExportRank = (item) => {
        const upper = String(item.publicData.status || '').toUpperCase();
        if (upper.includes('GOLD')) return 4;
        if (upper.includes('SILVER')) return 3;
        if (upper.includes('BRONZE')) return 2;
        if (upper.includes('MERIT')) return 1;
        return 0;
      };
      const exportRows = matches
        .filter((item) => getExportRank(item) > 0)
        .sort((a, b) => (getExportRank(b) - getExportRank(a)) || a.namaSort.localeCompare(b.namaSort, 'id-ID'));

      if (String(query.format || '').toLowerCase() === 'xlsx') {
        if (!exportRows.length) {
          console.log(`[IKSC Export Empty | ${formatWibTime()}] Pengunjung mencoba unduh Rekap Medalis (.xlsx) sekolah: "${rawQuery}" (filter: ${status}) | Hasil: 0 (${Date.now() - startedAt}ms)`);
          return res.status(404).json({ success: false, message: 'Tidak ada peraih medali atau merit pada pencarian sekolah ini.' });
        }

        const ExcelJS = require('exceljs');
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Alat Pencarian Hasil IKSC 2026';
        workbook.created = new Date();

        const sheet = workbook.addWorksheet('Rekap Medalis', {
          views: [{ state: 'frozen', ySplit: 1 }]
        });

        const headers = ['Nama Peserta', 'Kode Peserta', 'Kelas', 'Nama Sekolah', 'Hasil'];
        const headerRow = sheet.addRow(headers);
        headerRow.height = 26;

        const thinBorder = {
          top: { style: 'thin', color: { argb: 'FFDCE6F2' } },
          left: { style: 'thin', color: { argb: 'FFDCE6F2' } },
          bottom: { style: 'thin', color: { argb: 'FFDCE6F2' } },
          right: { style: 'thin', color: { argb: 'FFDCE6F2' } }
        };

        headerRow.eachCell((cell, colNumber) => {
          cell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF083161' } };
          cell.alignment = { vertical: 'middle', horizontal: [2, 3, 5].includes(colNumber) ? 'center' : 'left' };
          cell.border = {
            ...thinBorder,
            bottom: { style: 'medium', color: { argb: 'FF052240' } }
          };
        });

        const maxLens = [24, 16, 10, 32, 18];
        const limitedRows = exportRows.slice(0, 5000);
        const statusPalette = {
          4: { fill: 'FFFEF3C7', font: 'FF92400E' },
          3: { fill: 'FFF1F5F9', font: 'FF334155' },
          2: { fill: 'FFFFEDD5', font: 'FF9A3412' },
          1: { fill: 'FFE0F2FE', font: 'FF075985' }
        };

        limitedRows.forEach((item, index) => {
          const p = item.publicData;
          const nama = String(p.nama || '').trim();
          const kode = String(p.id_peserta || '').trim();
          const kelasStr = String(p.kelas || '').trim();
          const kelasVal = /^\d+$/.test(kelasStr) ? Number.parseInt(kelasStr, 10) : kelasStr;
          const sekolah = String(p.sekolah || '').trim();
          const hasil = String(p.status || '').trim();

          maxLens[0] = Math.min(55, Math.max(maxLens[0], nama.length + 3));
          maxLens[1] = Math.min(24, Math.max(maxLens[1], kode.length + 3));
          maxLens[2] = Math.min(12, Math.max(maxLens[2], kelasStr.length + 4));
          maxLens[3] = Math.min(60, Math.max(maxLens[3], sekolah.length + 3));
          maxLens[4] = Math.min(24, Math.max(maxLens[4], hasil.length + 4));

          const row = sheet.addRow([nama, kode, kelasVal, sekolah, hasil]);
          row.height = 21;
          const zebraArgb = index % 2 === 1 ? 'FFF8FBFF' : 'FFFFFFFF';
          const badgeStyle = statusPalette[getExportRank(item)] || statusPalette[1];

          row.eachCell((cell, colNumber) => {
            cell.border = thinBorder;
            if (colNumber === 5) {
              cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: badgeStyle.font } };
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: badgeStyle.fill } };
              cell.alignment = { vertical: 'middle', horizontal: 'center' };
            } else {
              cell.font = { name: 'Calibri', size: 10.5, color: { argb: 'FF0E2540' } };
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraArgb } };
              cell.alignment = { vertical: 'middle', horizontal: colNumber === 2 || colNumber === 3 ? 'center' : 'left' };
            }
          });
        });

        sheet.columns = maxLens.map((width) => ({ width }));
        sheet.autoFilter = { from: 'A1', to: `E${limitedRows.length + 1}` };

        const buffer = await workbook.xlsx.writeBuffer();
        const safeName = rawQuery.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'Sekolah';

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="Rekap_Medalis_${safeName}_IKSC_2026.xlsx"`);
        console.log(`[IKSC Export | ${formatWibTime()}] Pengunjung mengunduh Rekap Medalis (.xlsx) sekolah: "${rawQuery}" (filter: ${status}) | Baris: ${limitedRows.length} (${Date.now() - startedAt}ms)`);
        return res.status(200).send(Buffer.from(buffer));
      }

      console.log(`[IKSC Export JSON | ${formatWibTime()}] Pengunjung mengambil daftar medalis (JSON) sekolah: "${rawQuery}" (filter: ${status}) | Hasil: ${exportRows.length} (${Date.now() - startedAt}ms)`);
      return res.status(200).json({
        success: true,
        mode,
        export: 'medalis',
        total_found: exportRows.length,
        data: exportRows.slice(0, 2000).map((item) => item.publicData)
      });
    }

    const requestedLimit = Number.parseInt(query.limit, 10);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : DEFAULT_LIMIT));
    const totalFound = matches.length;
    const totalPages = Math.max(1, Math.ceil(totalFound / limit));
    const requestedPage = Number.parseInt(query.page, 10);
    const page = Math.min(totalPages, Math.max(1, Number.isFinite(requestedPage) ? requestedPage : 1));
    const offset = (page - 1) * limit;

    const elapsedMs = Date.now() - startedAt;
    const modeLabel = mode === 'sekolah'
      ? `sekolah: "${rawQuery}" (filter: ${status}, hal: ${page}/${totalPages})`
      : mode === 'id'
        ? `ID peserta: "${rawQuery}"`
        : `nama peserta: "${rawQuery}"`;
    console.log(`[IKSC Search | ${formatWibTime()}] [${source}] Pengunjung mencari ${modeLabel} | Hasil: ${totalFound} (${elapsedMs}ms)`);

    return res.status(200).json({
      success: true,
      mode,
      page,
      limit,
      total_pages: totalPages,
      total_found: totalFound,
      data: matches.slice(offset, offset + limit).map((item) => item.publicData)
    });
  } catch (error) {
    console.error(`[API Error] ${error.message}`);
    return res.status(500).json({ success: false, message: 'Terjadi kendala teknis pada server.' });
  }
};
