// Connecteur MCP minimal pour Agnes AI (transport HTTP « streamable », sans état).
// Variables : AGNES_KEY (clé sk-…), MCP_SECRET (partie secrète de l'adresse), PORT.
const http = require('http');
const API = process.env.AGNES_API || 'https://apihub.agnes-ai.com/v1', POLL = process.env.AGNES_POLL || 'https://apihub.agnes-ai.com/agnesapi';
const IMG = 'agnes-image-2.5-flash', VID = 'agnes-video-v2.0', VID2 = 'agnes-video-2.5-flash', TXT = 'agnes-2.5-flash';
const KEY = process.env.AGNES_KEY || '', SECRET = process.env.MCP_SECRET || '';
const PORT = process.env.PORT || 3000;

const TOOLS = [
  { name: 'agnes_produce_episode',
    description: "Lance la production automatique d'un épisode complet sur le serveur : pour chaque plan, le serveur attend qu'Agnes ait de la place (il réessaie tout seul), lance la vidéo parlée, la récupère, puis assemble l'épisode en un seul MP4 vertical avec sous-titres mot à mot. Fonctionne même quand la conversation est fermée. Renvoie un job_id à suivre avec agnes_episode_status.",
    inputSchema: { type: 'object', properties: {
      title: { type: 'string', description: "Titre affiché au début, ex. « PERSONNES FRUITS — ÉPISODE 2 »." },
      plans: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', properties: {
        image_url: { type: 'string', description: 'Image de départ du plan.' },
        prompt: { type: 'string', description: 'Action, gestes, et répliques en français avec voix (lips in sync).' },
        captions: { type: 'string', description: 'Texte des répliques à afficher mot à mot.' } }, required: ['image_url', 'prompt'] } } },
      required: ['title', 'plans'] } },
  { name: 'agnes_episode_status',
    description: "État d'un épisode lancé avec agnes_produce_episode : plans en attente, en cours, prêts, et le lien du MP4 final quand il est monté. Sans job_id, liste les épisodes.",
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } } } },

  { name: 'agnes_generate_image',
    description: "Crée une image avec Agnes AI. Renvoie l'image et son URL (à réutiliser comme référence ou comme première image d'une vidéo). Pour un personnage cohérent, passe l'URL d'une image précédente dans reference_urls.",
    inputSchema: { type: 'object', properties: {
      prompt: { type: 'string', description: "Description de l'image, de préférence en anglais." },
      ratio: { type: 'string', enum: ['9:16', '16:9', '1:1'], description: 'Format, 9:16 par défaut.' },
      reference_urls: { type: 'array', items: { type: 'string' }, maxItems: 4, description: "URLs d'images de référence (personnage, décor)." } },
      required: ['prompt'] } },
  { name: 'agnes_create_video',
    description: "Lance une vidéo Agnes (environ 8 s) à partir d'une image de départ et d'une description de l'action ; les personnages peuvent parler (mettre la réplique en français entre guillemets dans le prompt). Renvoie un video_id : vérifier ensuite avec agnes_video_status (compter 1 à 5 minutes).",
    inputSchema: { type: 'object', properties: {
      prompt: { type: 'string', description: "Action, caméra et réplique, ex. : The strawberry flexes and says in French, lips in sync: \"Rigole. Un jour, tu verras.\"" },
      image_url: { type: 'string', description: "URL de l'image de départ (renvoyée par agnes_generate_image)." },
      ratio: { type: 'string', enum: ['9:16', '16:9', '1:1'], description: 'Format, 9:16 par défaut.' } },
      required: ['prompt', 'image_url'] } },
  { name: 'agnes_video_status',
    description: "Donne l'état d'une vidéo Agnes lancée avec agnes_create_video, et son URL quand elle est prête.",
    inputSchema: { type: 'object', properties: { video_id: { type: 'string' } }, required: ['video_id'] } },
  { name: 'agnes_chat',
    description: 'Pose une question au modèle de texte Agnes (aide au script, traduction de prompts…).',
    inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } },
];

const dims = r => r === '16:9' ? [854, 480] : r === '1:1' ? [640, 640] : [480, 854];
async function agnes(path, body) {
  const r = await fetch(API + path, { method: 'POST', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) {
    const why = r.status === 401 || r.status === 403 ? 'clé Agnes refusée' : r.status === 402 ? 'crédit Agnes épuisé' : r.status === 429 ? 'trop de demandes, réessayer dans une minute' : r.status === 503 ? 'file Agnes saturée, réessayer plus tard' : 'erreur Agnes';
    throw new Error(`${why} (HTTP ${r.status}) ${t.slice(0, 160)}`);
  }
  try { return JSON.parse(t); } catch { throw new Error('réponse Agnes illisible'); }
}
const text = s => ({ content: [{ type: 'text', text: s }] });

async function callTool(name, a) {
  if (!KEY) return { ...text('AGNES_KEY manquante sur le serveur.'), isError: true };
  if (name === 'agnes_produce_episode') {
    const id = 'ep' + Date.now().toString(36);
    JOBS[id] = { id, title: String(a.title || ''), created: Date.now(), state: 'en attente', plans: a.plans.map((p, i) => ({ n: i + 1, image_url: String(p.image_url), prompt: String(p.prompt), captions: String(p.captions || ''), st: 'attente', tries: 0 })) };
    saveJobs(); tick();
    return text(`Épisode lancé. job_id : ${id}\n${a.plans.length} plans. Le serveur réessaie tout seul quand la file Agnes est pleine. Suivre avec agnes_episode_status.`);
  }
  if (name === 'agnes_episode_status') {
    if (!a.job_id) return text(Object.values(JOBS).map(j => `${j.id} · ${j.title} · ${j.state}${j.url ? ' · ' + j.url : ''}`).join('\n') || 'Aucun épisode.');
    const j = JOBS[a.job_id]; if (!j) return { ...text('job inconnu'), isError: true };
    if (j.kind === 'lipsync') return text(`${j.title}\nÉtat : ${j.state}${j.url ? '\nVIDÉO : ' + j.url : ''}`);
    return text(`${j.title}\nÉtat : ${j.state}${j.url ? '\nVIDÉO FINALE : ' + j.url : ''}\n` + j.plans.map(p => `Plan ${p.n} : ${p.st}${p.err ? ' (' + p.err.slice(0, 80) + ')' : ''}${p.url ? ' ✓' : ''}`).join('\n'));
  }
  if (name === 'agnes_generate_image') {
    const body = { model: IMG, prompt: String(a.prompt), n: 1, size: '1K', ratio: a.ratio || '9:16', extra_body: { response_format: 'url' } };
    if (Array.isArray(a.reference_urls) && a.reference_urls.length) body.extra_body.image = a.reference_urls.slice(0, 4);
    const d = await agnes('/images/generations', body);
    const it = d.data && d.data[0]; if (!it) throw new Error("aucune image reçue");
    const out = [];
    let url = it.url;
    if (it.b64_json) out.push({ type: 'image', data: it.b64_json, mimeType: 'image/png' });
    else if (url) {
      try { const r = await fetch(url); const b = Buffer.from(await r.arrayBuffer());
        if (b.length < 3.5e6) out.push({ type: 'image', data: b.toString('base64'), mimeType: r.headers.get('content-type') || 'image/png' }); } catch {}
    }
    out.push({ type: 'text', text: url ? 'URL : ' + url : "Image reçue en base64 (pas d'URL : elle ne peut pas servir de référence)." });
    return { content: out };
  }
  if (name === 'agnes_create_video') {
    const [w, h] = dims(a.ratio || '9:16');
    const pick = d => d.video_id || d.id || d.task_id || (d.data && (d.data.video_id || d.data.id));
    let d, model = VID, first = '';
    // Modèle gratuit d'abord ; s'il est indisponible, modèle 2.5 flash (10 s, 720p)
    try { d = await agnes('/videos', { model: VID, prompt: String(a.prompt), num_frames: 97, frame_rate: 12, width: w, height: h, image: String(a.image_url) }); }
    catch (e) {
      first = e.message;
      model = VID2;
      d = await agnes('/videos', { model: VID2, prompt: String(a.prompt), seconds: '10', mode: 'keyframe', size: '720P', first_frame: String(a.image_url) });
    }
    const id = pick(d);
    if (!id) throw new Error('pas de video_id reçu : ' + JSON.stringify(d).slice(0, 200));
    return text(`Vidéo lancée (${model}). video_id : ${model === VID2 ? '2.5|' : ''}${id}\nVérifie avec agnes_video_status dans 1 à 2 minutes.` + (first ? `\n(Modèle gratuit indisponible : ${first.slice(0, 80)})` : ''));
  }
  if (name === 'agnes_video_status') {
    let id = String(a.video_id), mdl = VID;
    if (id.startsWith('2.5|')) { id = id.slice(4); mdl = VID2; }
    const ids = [id];
    try { if (id.startsWith('video_')) { let b = id.slice(6); while (b.length % 4) b += '='; const m = Buffer.from(b, 'base64').toString().match(/video_id:([^;]+)/); if (m) ids.push(m[1].trim()); } } catch {}
    let last = 'introuvable pour l’instant';
    for (const v of ids) {
      const r = await fetch(`${POLL}?video_id=${encodeURIComponent(v)}&model_name=${encodeURIComponent(mdl)}`, { headers: { Authorization: 'Bearer ' + KEY } });
      if (r.status === 404) continue;
      if (!r.ok) { last = 'HTTP ' + r.status; continue; }
      const d = await r.json();
      const st = String(d.status || d.state || 'inconnu').toLowerCase();
      const url = (d.metadata && d.metadata.url) || d.url || (d.output && d.output.url) || (d.data && d.data.url);
      if (url) return text(`Vidéo prête ✓\nURL : ${url}`);
      if (/fail|error|cancel/.test(st)) return { ...text(`Échec de la vidéo (${st}). ${JSON.stringify(d).slice(0, 200)}`), isError: true };
      return text(`En cours : ${st}${d.progress ? ' ' + d.progress + '%' : ''}. Revérifier dans une minute.`);
    }
    return text('Statut : ' + last + '. Revérifier dans une minute.');
  }
  if (name === 'agnes_chat') {
    // Commandes de production passées par l'outil texte (liste d'outils mise en cache côté client)
    const pr = String(a.prompt || '');
    if (pr.startsWith('PRODUCE_EPISODE:')) return callTool('agnes_produce_episode', JSON.parse(pr.slice(16)));
    if (pr.startsWith('LIPSYNC_EPISODE:')) {
      const spec = JSON.parse(pr.slice(16)); const id = 'ls' + Date.now().toString(36);
      const job = JOBS[id] = { id, title: spec.title || '', shots: spec.shots, state: 'démarrage', kind: 'lipsync' }; saveJobs();
      require('./lipsync').renderEpisode(job, DATA, tts).then(() => { job.state = 'terminé'; job.url = `${PUBLIC}/files/${SECRET}/${id}.mp4`; saveJobs(); })
        .catch(e => { job.state = 'échec : ' + String((e && e.message) || e).slice(0, 300); saveJobs(); });
      return text(`Rendu lancé. job_id : ${id}`);
    }
    if (pr.startsWith('PAUSE:') || pr.startsWith('RESUME:')) {
      const p = pr.startsWith('PAUSE:'), job = JOBS[pr.slice(p ? 6 : 7).trim()]; if (!job) return text('job inconnu');
      job.paused = p; saveJobs(); return text((p ? 'En pause : ' : 'Repris : ') + job.id);
    }
    if (pr.startsWith('RERUN:')) {
      const job = JOBS[pr.slice(6).trim()]; if (!job) return text('job inconnu');
      job.state = 'démarrage'; delete job.url; saveJobs();
      require('./lipsync').renderEpisode(job, DATA, tts).then(() => { job.state = 'terminé'; job.url = `${PUBLIC}/files/${SECRET}/${job.id}.mp4`; saveJobs(); })
        .catch(e => { job.state = 'échec : ' + String((e && e.message) || e).slice(0, 300); saveJobs(); });
      return text('Relancé : ' + job.id);
    }
    if (pr.startsWith('TTS_TEST:')) {
      const [voice, ...rest] = pr.slice(9).split('|'); const out = [];
      try { const b = await ttsEdge(rest.join('|') || 'Bonsoir à tous', voice || 'fr-FR-HenriNeural'); out.push('Edge OK ' + b.length + ' octets'); edgeOk = true; } catch (e) { out.push('Edge KO : ' + (e && e.message)); }
      return text(out.join('\n'));
    }
    if (pr.startsWith('FRAME:')) {
      const [jid, t] = pr.slice(6).split('@'); const f = `${DATA}/out/${jid.trim()}.mp4`;
      if (!fs.existsSync(f)) return text('pas encore de fichier');
      const b64 = await require('./lipsync').frameAt(f, parseFloat(t) || 1);
      return { content: [{ type: 'image', data: b64, mimeType: 'image/jpeg' }] };
    }
    if (pr.startsWith('EPISODE_STATUS:')) return callTool('agnes_episode_status', { job_id: pr.slice(15).trim() || undefined });
    const d = await agnes('/chat/completions', { model: TXT, messages: [{ role: 'user', content: String(a.prompt) }], max_tokens: 1500 });
    return text(String(d.choices?.[0]?.message?.content || '(réponse vide)'));
  }
  return { ...text('Outil inconnu : ' + name), isError: true };
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return null; // notification
  const ok = result => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return ok({ protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'agnes-ai', version: '1.0.0' } });
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: TOOLS });
  if (method === 'tools/call') {
    try { return ok(await callTool(params.name, params.arguments || {})); }
    catch (e) { return ok({ ...text('Erreur : ' + e.message), isError: true }); }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Méthode inconnue : ' + method } };
}

// ---------- Production automatique ----------
const fs = require('fs'), pathm = require('path'), { execFile } = require('child_process');
const DATA = process.env.DATA_DIR || '/tmp/agnes-data';
fs.mkdirSync(DATA + '/out', { recursive: true });
let JOBS = {}; try { JOBS = JSON.parse(fs.readFileSync(DATA + '/jobs.json', 'utf8')); } catch {}
const saveJobs = () => { try { fs.writeFileSync(DATA + '/jobs.json', JSON.stringify(JOBS)); } catch {} };
const PUBLIC = process.env.PUBLIC_URL || '';
let lastSubmit = 0, busy = false;
async function submit(p) {
  const body = { model: VID, prompt: p.prompt, num_frames: 241, frame_rate: 24, width: 576, height: 1024, image: p.image_url };
  try { const d = await agnes('/videos', body); return { id: d.video_id || d.id || d.task_id, model: VID }; }
  catch (e) {
    if (!/HTTP (500|503|429)/.test(e.message)) throw e;
    const d = await agnes('/videos', { model: VID2, prompt: p.prompt, seconds: '10', mode: 'keyframe', size: '720P', first_frame: p.image_url });
    return { id: d.video_id || d.id || d.task_id, model: VID2 };
  }
}
async function poll(p) {
  const ids = [p.vid];
  try { if (p.vid.startsWith('video_')) { let b = p.vid.slice(6); while (b.length % 4) b += '='; const m = Buffer.from(b, 'base64').toString().match(/video_id:([^;]+)/); if (m) ids.push(m[1].trim()); } } catch {}
  for (const v of ids) {
    const r = await fetch(`${POLL}?video_id=${encodeURIComponent(v)}&model_name=${encodeURIComponent(p.model)}`, { headers: { Authorization: 'Bearer ' + KEY } });
    if (!r.ok) continue;
    const d = await r.json(); const st = String(d.status || d.state || '').toLowerCase();
    const url = (d.metadata && d.metadata.url) || d.url || (d.output && d.output.url) || (d.data && d.data.url);
    if (url) return { url };
    if (/fail|error|cancel/.test(st)) return { fail: st };
  }
  return {};
}
const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { maxBuffer: 1e8 }, (e, so, se) => e ? rej(new Error(String(se).slice(-400))) : res()));
async function assemble(j) {
  const dir = `${DATA}/${j.id}`; fs.mkdirSync(dir, { recursive: true });
  const FONT = pathm.join(__dirname, 'Anton-Regular.ttf');
  const parts = [];
  for (const p of j.plans) {
    const raw = `${dir}/raw${p.n}.mp4`, out = `${dir}/p${p.n}.mp4`;
    const r = await fetch(p.url); fs.writeFileSync(raw, Buffer.from(await r.arrayBuffer()));
    // durée
    const dur = await new Promise(res => execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', raw], (e, so) => res(parseFloat(so) || 8)));
    const words = p.captions.replace(/[«»"]/g, '').split(/\s+/).filter(Boolean);
    const m = []; for (const w of words) { if (m.length && /^[!?:;…,.]+$/.test(w)) m[m.length - 1] += w; else m.push(w); }
    const t0 = 0.4, span = Math.max(1, dur - 1.0), step = m.length ? span / m.length : 0;
    let vf = 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30';
    m.forEach((w, i) => {
      const f = `${dir}/w${p.n}_${i}.txt`; fs.writeFileSync(f, w.toUpperCase());
      vf += `,drawtext=fontfile=${FONT}:textfile=${f}:fontsize=78:fontcolor=white:borderw=7:bordercolor=black:x=(w-text_w)/2:y=h*0.62:enable='between(t,${(t0 + i * step).toFixed(2)},${(t0 + (i + 1) * step).toFixed(2)})'`;
    });
    if (p.n === 1 && j.title) {
      const tf = `${dir}/title.txt`; fs.writeFileSync(tf, j.title.toUpperCase());
      vf += `,drawtext=fontfile=${FONT}:textfile=${tf}:fontsize=54:fontcolor=0xFFD65C:borderw=6:bordercolor=black:x=(w-text_w)/2:y=h*0.12:enable='between(t,0,2.5)'`;
    }
    await run('ffmpeg', ['-y', '-i', raw, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-filter_complex', `[0:v]${vf}[v]`, '-map', '[v]', '-map', '0:a?', '-map', '1:a', '-shortest', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-ac', '2', out]).catch(async () => {
      // clip sans piste audio : on garde la piste silencieuse
      await run('ffmpeg', ['-y', '-i', raw, '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-filter_complex', `[0:v]${vf}[v]`, '-map', '[v]', '-map', '1:a', '-shortest', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out]);
    });
    parts.push(out);
  }
  fs.writeFileSync(`${dir}/list.txt`, parts.map(f => `file '${f}'`).join('\n'));
  const final = `${DATA}/out/${j.id}.mp4`;
  await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', `${dir}/list.txt`, '-c', 'copy', '-movflags', '+faststart', final]);
  return `${PUBLIC}/files/${SECRET}/${j.id}.mp4`;
}
async function tick() {
  if (busy) return; busy = true;
  try {
    for (const j of Object.values(JOBS)) {
      if (j.kind === 'lipsync' || j.paused || j.url || j.state.startsWith('échec')) continue;
      for (const p of j.plans) {
        if (p.st === 'attente' && Date.now() - lastSubmit > +(process.env.GAP_MS || 65000)) {
          lastSubmit = Date.now(); p.tries++;
          try { const r = await submit(p); if (r.id) { p.vid = r.id; p.model = r.model; p.st = 'en cours'; p.since = Date.now(); p.err = ''; } }
          catch (e) { p.err = e.message; if (!/HTTP (500|503|429)/.test(e.message) && p.tries > 3) p.st = 'échec'; }
        } else if (p.st === 'en cours') {
          try { const r = await poll(p); if (r.url) { p.url = r.url; p.st = 'prêt'; } else if (r.fail) { p.st = 'attente'; p.err = 'échec Agnes, relancé'; } else if (Date.now() - p.since > 40 * 60000) { p.st = 'attente'; p.err = 'trop long, relancé'; } } catch {}
        }
      }
      const ready = j.plans.filter(p => p.st === 'prêt').length;
      j.state = ready === j.plans.length ? 'montage' : `${ready}/${j.plans.length} plans prêts`;
      if (ready === j.plans.length) {
        try { j.url = await assemble(j); j.state = 'terminé'; } catch (e) { j.state = 'échec du montage : ' + e.message.slice(0, 200); }
      }
      saveJobs();
    }
  } finally { busy = false; }
}
setInterval(tick, +(process.env.TICK_MS || 20000));

// ---------- Voix (TTS gratuit Edge) ----------
const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
async function ttsEdge(textIn, voice, rate, pitch) {
  const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
  const t = new MsEdgeTTS();
  await t.setMetadata(voice || 'fr-FR-HenriNeural', OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
  const { audioStream } = t.toStream(esc(textIn), { rate: rate || '+0%', pitch: pitch || '+0Hz' });
  const chunks = [];
  await new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('délai TTS')), 30000); audioStream.on('data', c => chunks.push(c)); audioStream.on('close', () => { clearTimeout(to); res(); }); audioStream.on('error', e => rej(new Error('TTS : ' + (e && e.message || e)))); });
  try { t.close(); } catch {}
  const b = Buffer.concat(chunks); if (b.length < 1000) throw new Error('TTS vide'); return b;
}
// Secours : voix Google (une seule voix, timbre changé par personnage)
async function ttsGoogle(textIn, pitch) {
  const parts = String(textIn).match(/[^.!?…]+[.!?…]*\s*/g) || [String(textIn)], bufs = [];
  for (const p of parts) {
    const r = await fetch('https://translate.google.com/translate_tts?ie=UTF-8&tl=fr&client=tw-ob&q=' + encodeURIComponent(p.trim().slice(0, 190)), { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) throw new Error('TTS Google ' + r.status);
    bufs.push(Buffer.from(await r.arrayBuffer()));
  }
  const b = Buffer.concat(bufs);
  const hz = parseFloat(pitch) || 0; if (!hz) return b;
  const f = 1 + hz / 60, tmp = `/tmp/g${Date.now()}`;
  fs.writeFileSync(tmp + '.mp3', b);
  await new Promise((res, rej) => execFile('ffmpeg', ['-y', '-i', tmp + '.mp3', '-af', `asetrate=24000*${f.toFixed(3)},aresample=24000,atempo=${(1 / f).toFixed(3)}`, tmp + 'o.mp3'], e => e ? rej(e) : res()));
  return fs.readFileSync(tmp + 'o.mp3');
}
let edgeOk = true;
async function tts(textIn, voice, rate, pitch) {
  if (edgeOk) { try { return await ttsEdge(textIn, voice, rate, pitch); } catch (e) { console.log('Edge TTS indisponible :', e.message); edgeOk = false; } }
  return ttsGoogle(textIn, pitch);
}

http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/' || path === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (SECRET && path.startsWith(`/files/${SECRET}/`)) {
    const f = `${DATA}/out/${pathm.basename(path)}`;
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fs.statSync(f).size, 'Content-Disposition': `inline; filename="${pathm.basename(path)}"` });
    return fs.createReadStream(f).pipe(res);
  }
  if (SECRET && path === `/tts/${SECRET}`) {
    const u = new URL(req.url, 'http://x');
    tts(u.searchParams.get('text') || '', u.searchParams.get('voice'), u.searchParams.get('rate'), u.searchParams.get('pitch'))
      .then(b => { res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': b.length }); res.end(b); })
      .catch(e => { res.writeHead(500); res.end(String(e.message || e)); });
    return;
  }
  if (!SECRET || path !== '/mcp/' + SECRET) { res.writeHead(404); return res.end(); }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 2e6) req.destroy(); });
  req.on('end', async () => {
    let msg; try { msg = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
    const out = Array.isArray(msg) ? (await Promise.all(msg.map(handle))).filter(Boolean) : await handle(msg);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
}).listen(PORT, () => console.log('Agnes MCP prêt sur le port ' + PORT));
