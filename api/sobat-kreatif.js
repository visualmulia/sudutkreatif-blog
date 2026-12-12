// SudutKreatif Sobat Kreatif — Serverless Grounded RAG, Modal Parser & Kalkulator Matcher
// Uses process.env.DEEPSEEK_API_KEY (with optional Gemini/OpenAI fallback)
// plus deterministic matching against /kreatif-index.json when offline or unconfigured.

const INDEX_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedIndex = null;
let cachedAt = 0;

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 25;
const ipHits = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const entry = ipHits.get(ip);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    ipHits.set(ip, { windowStart: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX;
}

async function loadArticleIndex(req) {
  const now = Date.now();
  if (cachedIndex && now - cachedAt < INDEX_CACHE_TTL_MS) {
    return cachedIndex;
  }

  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const isLocalHost = host && (host.includes('localhost') || host.startsWith('127.0.0.1'));
  const proto = req.headers['x-forwarded-proto'] || (isLocalHost ? 'http' : 'https');

  if (host) {
    try {
      const resp = await fetch(`${proto}://${host}/kreatif-index.json`, {
        headers: { Accept: 'application/json' },
      });
      if (resp.ok) {
        const json = await resp.json();
        if (Array.isArray(json.articles)) {
          cachedIndex = json.articles;
          cachedAt = now;
          return cachedIndex;
        }
      }
    } catch {
      // Fallback below if HTTP fetch fails
    }
  }

  try {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const localJson = JSON.parse(await fs.readFile(path.join(process.cwd(), 'dist', 'kreatif-index.json'), 'utf-8'));
    if (Array.isArray(localJson.articles)) {
      cachedIndex = localJson.articles;
      cachedAt = now;
      return cachedIndex;
    }
  } catch {
    // Ignore disk fallback error in serverless functions
  }

  return cachedIndex || [];
}

function parseModalIdr(query) {
  const m = query.match(/(?:rp\.?\s*)?(\d+(?:[.,]\d+)?)\s*(juta|jt|ribu|rb|k|m)?/i);
  if (!m) return null;
  const raw = m[1].replace(/\./g, '').replace(',', '.');
  let num = parseFloat(raw);
  if (Number.isNaN(num)) return null;
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'juta' || unit === 'jt' || unit === 'm') num *= 1_000_000;
  else if (unit === 'ribu' || unit === 'rb' || unit === 'k') num *= 1_000;
  else if (num < 10_000) return null;
  return num;
}

function formatRupiah(num) {
  return 'Rp ' + Math.round(num).toLocaleString('id-ID');
}

function selectMatchingTool(query) {
  const q = query.toLowerCase();
  if (/hpp|harga jual|untung|margin|bep|balik modal|potongan|marketplace|shopee|tokopedia|gofood|admin|kemasan/.test(q)) {
    return {
      href: '/kalkulator-usaha#kalkulator-hpp',
      label: 'Kalkulator HPP & Harga Jual',
      title: 'Hitung HPP, Harga Jual Aman Marketplace & Titik Balik Modal (BEP)',
    };
  }
  return {
    href: '/kalkulator-usaha#ide-usaha',
    label: 'Cari Ide Usaha Sesuai Modal',
    title: 'Cocokkan Modal & Waktu Luangmu Jadi Ide Usaha Kreatif Realistis',
  };
}

function scoreArticle(article, query) {
  const q = query.toLowerCase();
  const stop = new Set([
    'yang', 'dan', 'untuk', 'cara', 'gimana', 'bagaimana', 'bisa', 'atau', 'kalau',
    'dengan', 'dari', 'berapa', 'apa', 'saya', 'aku', 'kamu', 'kita', 'tips',
    'usaha', 'bisnis', 'buat', 'mau', 'di', 'ke', 'rumah', 'rumahan'
  ]);

  const terms = q
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stop.has(w));

  const title = (article.title || '').toLowerCase();
  const desc = (article.description || '').toLowerCase();
  const tags = (article.tags || []).join(' ').toLowerCase();
  const body = (article.excerpt || '').toLowerCase();
  const slug = (article.slug || '').toLowerCase();

  let score = 0;
  for (const term of terms) {
    if (title.includes(term)) score += 8;
    if (tags.includes(term)) score += 5;
    if (desc.includes(term)) score += 4;
    if (body.includes(term)) score += 2;
  }

  const intentRules = [
    { re: /ide|modal|mulai|sampingan|2027|digital|hampers|lilin|sambal|po|pre.?order/, boost: /ide-usaha|modal-kecil|hpp/ },
    { re: /hpp|harga jual|untung|margin|potongan|admin|marketplace|bep|balik modal/, boost: /hpp|harga-jual/ },
    { re: /foto|lampu|cahaya|pencahayaan|lighting|studio/, boost: /pencahayaan|ruang-kerja|monitor-bar/ },
    { re: /meja|kursi|ruang sempit|kamar|kos|kabel|ergonomis/, boost: /meja|kursi|sempit|kos|kabel|dual-monitor/ },
  ];

  for (const rule of intentRules) {
    if (rule.re.test(q) && rule.boost.test(`${slug} ${title} ${tags}`)) {
      score += 7;
    }
  }

  // Slight boost to creative-economy cornerstone guides on broad business queries
  if (/ide|modal|jualan|produk|ekonomi kreatif|sampingan/.test(q) && /ide-usaha|hpp/.test(slug)) {
    score += 4;
  }

  return score;
}

function selectTopArticles(articles, query, limit = 3) {
  const scored = articles
    .map((a) => ({ article: a, score: scoreArticle(a, query) }))
    .sort((a, b) => b.score - a.score);

  const positive = scored.filter((x) => x.score > 0).slice(0, limit).map((x) => x.article);
  if (positive.length > 0) return positive;

  const fallbackSlugs = [
    'ide-usaha-kreatif-rumahan-modal-kecil-menuju-2027',
    'cara-menghitung-hpp-dan-harga-jual-usaha-kreatif-rumahan',
    'cara-menciptakan-pencahayaan-ruang-kerja-yang-nyaman',
  ];
  const picks = fallbackSlugs
    .map((s) => articles.find((a) => a.slug === s))
    .filter(Boolean);

  return picks.length > 0 ? picks : articles.slice(0, limit);
}

function buildGroundedFallbackReply(query, matched, toolRec) {
  const modal = parseModalIdr(query);
  const parts = [];

  if (modal !== null) {
    parts.push(`Dengan acuan modal **${formatRupiah(modal)}**, ini beberapa langkah dan panduan SudutKreatif yang paling pas untuk kamu mulai dari rumah:`);
  } else {
    parts.push(`Dari arsip Sudut Ekonomi Kreatif, ini panduan yang paling nyambung dengan pertanyaanmu sekarang:`);
  }

  matched.slice(0, 3).forEach((a) => {
    const snippet = a.description || (a.excerpt ? a.excerpt.slice(0, 140) + '...' : '');
    parts.push(`• **${a.title}** — ${snippet}`);
  });

  parts.push(`Biar hitungannya langsung pas dengan bahan dan saluran jualanmu, lanjut buka **${toolRec.label}** atau salah satu kartu panduan di bawah ya.`);
  return parts.join('\n\n');
}

async function queryLLM(query, history, matched, toolRec) {
  const deepseekKey = process.env.DEEPSEEK_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;

  if (!deepseekKey && !openaiKey && !geminiKey) {
    return null;
  }

  const contextBlock = matched
    .map((a, idx) => {
      return [
        `[Panduan ${idx + 1}] ${a.title}`,
        `URL: /blog/${a.slug}`,
        `Ringkasan: ${a.description || 'N/A'}`,
        `Isi Pokok: ${a.excerpt || ''}`,
      ].join('\n');
    })
    .join('\n\n---\n\n');

  const systemPrompt = [
    'Kamu adalah "Sobat Kreatif", asisten diskusi ide usaha kreatif rumahan & kalkulator HPP di blog SudutKreatif (sudutkreatif.web.id).',
    'Aturan gaya bicara:',
    '- Gunakan sapaan akrab "kamu" dan "kita" (JANGAN memakai "Anda").',
    '- Jujur, realistis, tanpa janji cepat kaya; fokus pada modal terjangkau, sistem pre-order agar nol stok menumpuk, dan cara cari pembeli pertama.',
    '- Jawab ringkas dan langsung membantu (2–4 kalimat atau 2–3 poin angka Rupiah realistis menuju 2027).',
    '- Utamakan rincian dari Referensi Panduan SudutKreatif di bawah. Bila ada biaya yang bervariasi, beri kisaran wajar dan arahkan ke kalkulator.',
    `- Jangan menuliskan URL mentah atau link Markdown [teks](/url) di dalam teks jawaban (karena kartu klik sudah tampil otomatis di bawah). Ajak pembaca mengeklik kartu "${toolRec.label}" atau panduan di bawah.`,
    '',
    'REFERENSI PANDUAN SUDUTKREATIF:',
    contextBlock,
  ].join('\n');

  const cleanHistory = Array.isArray(history)
    ? history
        .slice(-4)
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string')
        .map((h) => ({ role: h.role, content: h.content.slice(0, 400) }))
    : [];

  if (deepseekKey || openaiKey) {
    const apiKey = deepseekKey || openaiKey;
    const endpoint = deepseekKey
      ? 'https://api.deepseek.com/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
    const model = deepseekKey ? 'deepseek-chat' : 'gpt-4o-mini';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.45,
          max_tokens: 360,
          messages: [
            { role: 'system', content: systemPrompt },
            ...cleanHistory,
            { role: 'user', content: query },
          ],
        }),
      });

      if (resp.ok) {
        const data = await resp.json();
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (text) return text;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if (geminiKey) {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`;
    const resp = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: query }] }],
        generationConfig: { temperature: 0.45, maxOutputTokens: 360 },
      }),
    });

    if (resp.ok) {
      const data = await resp.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (text) return text;
    }
  }

  return null;
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
    .toString()
    .split(',')[0]
    .trim();

  if (isRateLimited(clientIp)) {
    res.status(429).json({ error: 'Tunggu sebentar ya, terlalu banyak pertanyaan dalam semenit.' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }

  const query = typeof body?.message === 'string' ? body.message.trim().slice(0, 500) : '';
  if (!query) {
    res.status(400).json({ error: 'Tulis pertanyaan seputar ide usaha, modal, atau hitung HPP dulu ya.' });
    return;
  }

  const articles = await loadArticleIndex(req);
  const matched = selectTopArticles(articles, query, 3);
  const toolRec = selectMatchingTool(query);

  let reply = null;
  let mode = 'grounded-index';

  try {
    const aiReply = await queryLLM(query, body?.history, matched, toolRec);
    if (aiReply) {
      reply = aiReply;
      mode = 'ai-rag';
    }
  } catch {
    // Graceful fallback
  }

  if (!reply) {
    reply = buildGroundedFallbackReply(query, matched, toolRec);
  }

  const recommendations = matched.map((a) => ({
    slug: a.slug,
    title: a.title,
    tag: (a.tags && a.tags[0]) || 'EKONOMI KREATIF',
  }));

  res.status(200).json({
    reply,
    recommendations,
    tool: toolRec,
    mode,
  });
}
