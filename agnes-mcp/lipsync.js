// Épisode « parlé » sans file vidéo : voix TTS + bouche ouverte/fermée calée sur la voix + caméra + sous-titres.
const fs = require('fs'), path = require('path'), { execFile } = require('child_process');
const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { maxBuffer: 2e8 }, (e, so, se) => e ? rej(new Error(String(se).slice(-500))) : res(so)));
const FPS = 30;

async function dl(url, file) { const r = await fetch(url); if (!r.ok) throw new Error('image ' + r.status); fs.writeFileSync(file, Buffer.from(await r.arrayBuffer())); }

async function envelope(wav) {
  const raw = wav + '.raw';
  await run('ffmpeg', ['-y', '-i', wav, '-ac', '1', '-ar', '16000', '-f', 's16le', raw]);
  const b = fs.readFileSync(raw), n = Math.floor(b.length / 2), win = 16000 / FPS, out = [];
  for (let i = 0; i < n; i += win) { let s = 0, c = 0; for (let j = Math.floor(i); j < Math.min(n, Math.floor(i + win)); j++) { const v = b.readInt16LE(j * 2) / 32768; s += v * v; c++; } out.push(Math.sqrt(s / Math.max(1, c))); }
  return out;
}

async function renderShot(dir, i, shot, tts, font, title) {
  const closed = `${dir}/c${i}.png`, open = `${dir}/o${i}.png`;
  await dl(shot.closed, closed); await dl(shot.open, open);
  // voix
  const parts = [];
  for (let k = 0; k < shot.lines.length; k++) {
    const L = shot.lines[k], mp3 = `${dir}/l${i}_${k}.mp3`;
    fs.writeFileSync(mp3, await tts(L.text, L.voice, L.rate, L.pitch));
    parts.push(mp3);
  }
  const wav = `${dir}/a${i}.wav`;
  // 0,4 s de silence au début, 0,3 s entre répliques, 0,5 s à la fin
  const inputs = [], filt = []; let idx = 0;
  const sil = d => { inputs.push('-f', 'lavfi', '-t', String(d), '-i', 'anullsrc=r=24000:cl=mono'); return `[${idx++}:a]`; };
  const seq = [sil(0.4)];
  parts.forEach((p, k) => { inputs.push('-i', p); seq.push(`[${idx++}:a]`); seq.push(sil(k < parts.length - 1 ? 0.3 : 0.6)); });
  await run('ffmpeg', ['-y', ...inputs, '-filter_complex', `${seq.map(s => s).join('')}concat=n=${seq.length}:v=0:a=1[a]`, '-map', '[a]', '-ar', '44100', '-ac', '2', wav]);
  const env = await envelope(wav), mx = Math.max(...env, 1e-4);
  // bouche : ouverte quand la voix est forte (avec un peu d'hystérésis et de rythme)
  const st = []; let on = false;
  for (let f = 0; f < env.length; f++) { const v = env[f] / mx; if (!on && v > 0.22) on = true; else if (on && v < 0.12) on = false; st.push(on); }
  for (let f = 2; f < st.length; f++) if (st[f] && st[f - 1] && st[f - 2] && f % 4 === 0) st[f] = false; // petites fermetures naturelles
  const dur = env.length / FPS;
  let cc = '', cur = null, run0 = 0;
  const push = (img, n) => { cc += `file '${img}'\nduration ${(n / FPS).toFixed(4)}\n`; };
  st.forEach((s, f) => { const img = s ? open : closed; if (img !== cur) { if (cur) push(cur, f - run0); cur = img; run0 = f; } });
  push(cur || closed, st.length - run0); cc += `file '${cur || closed}'\n`;
  fs.writeFileSync(`${dir}/m${i}.txt`, 'ffconcat version 1.0\n' + cc);
  // sous-titres mot à mot, répartis sur chaque réplique selon sa durée réelle
  let vf = `fps=${FPS},scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,zoompan=z='min(1+0.0009*on\\,1.18)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2.4-(ih/zoom/2.4)':s=720x1280:fps=${FPS}`;
  let t = 0.4;
  for (let k = 0; k < shot.lines.length; k++) {
    const d = parseFloat(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', parts[k]])) || 2;
    const words = shot.lines[k].text.replace(/[«»"]/g, '').split(/\s+/).filter(Boolean);
    const m = []; for (const w of words) { if (m.length && /^[!?:;…,.]+$/.test(w)) m[m.length - 1] += w; else m.push(w); }
    const tot = m.reduce((a, w) => a + w.length + 2, 0); let tt = t;
    const col = shot.lines[k].color || 'white';
    m.forEach((w, j) => {
      const wd = d * (w.length + 2) / tot, f = `${dir}/w${i}_${k}_${j}.txt`;
      fs.writeFileSync(f, w.toUpperCase());
      vf += `,drawtext=fontfile=${font}:textfile=${f}:fontsize=74:fontcolor=${col}:borderw=7:bordercolor=black:x=(w-text_w)/2:y=h*0.64:enable='between(t,${tt.toFixed(2)},${(tt + wd).toFixed(2)})'`;
      tt += wd;
    });
    t += d + 0.3;
  }
  if (title) { const tf = `${dir}/title.txt`; fs.writeFileSync(tf, title.toUpperCase()); vf += `,drawtext=fontfile=${font}:textfile=${tf}:fontsize=56:fontcolor=0xFFD65C:borderw=6:bordercolor=black:x=(w-text_w)/2:y=h*0.08:enable='between(t,0,3)'`; }
  const out = `${dir}/s${i}.mp4`;
  await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', `${dir}/m${i}.txt`, '-i', wav, '-vf', vf, '-t', dur.toFixed(2), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-shortest', out]);
  return out;
}

async function renderEpisode(job, dataDir, tts) {
  const dir = `${dataDir}/${job.id}`; fs.mkdirSync(dir, { recursive: true });
  const font = path.join(__dirname, 'Anton-Regular.ttf');
  const outs = [];
  for (let i = 0; i < job.shots.length; i++) {
    job.state = `voix et animation du plan ${i + 1}/${job.shots.length}`;
    outs.push(await renderShot(dir, i, job.shots[i], tts, font, i === 0 ? job.title : ''));
  }
  job.state = 'montage final';
  fs.writeFileSync(`${dir}/list.txt`, outs.map(f => `file '${f}'`).join('\n'));
  const final = `${dataDir}/out/${job.id}.mp4`;
  await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', `${dir}/list.txt`, '-c', 'copy', '-movflags', '+faststart', final]);
  return final;
}
async function frameAt(file, t) {
  const jpg = file + `.${t}.jpg`;
  await run('ffmpeg', ['-y', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=360:-2', jpg]);
  return fs.readFileSync(jpg).toString('base64');
}
module.exports = { renderEpisode, frameAt };
