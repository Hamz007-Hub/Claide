// Connecteur MCP minimal pour Agnes AI (transport HTTP « streamable », sans état).
// Variables : AGNES_KEY (clé sk-…), MCP_SECRET (partie secrète de l'adresse), PORT.
const http = require('http');
const API = 'https://apihub.agnes-ai.com/v1', POLL = 'https://apihub.agnes-ai.com/agnesapi';
const IMG = 'agnes-image-2.5-flash', VID = 'agnes-video-v2.0', VID2 = 'agnes-video-2.5-flash', TXT = 'agnes-2.5-flash';
const KEY = process.env.AGNES_KEY || '', SECRET = process.env.MCP_SECRET || '';
const PORT = process.env.PORT || 3000;

const TOOLS = [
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
      d = await agnes('/videos', { model: VID2, prompt: String(a.prompt), seconds: '10', mode: 'keyframe', size: '720P', aspect_ratio: a.ratio || '9:16', first_frame: String(a.image_url) });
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

http.createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/' || path === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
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
