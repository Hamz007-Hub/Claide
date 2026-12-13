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

async function lineAudio(dir, tag, L, tts) {
  const mp3 = `${dir}/${tag}.mp3`; fs.writeFileSync(mp3, await tts(L.text, L.voice, L.rate, L.pitch));
  const wav = `${dir}/${tag}.wav`;
  await run('ffmpeg', ['-y', '-f', 'lavfi', '-t', '0.25', '-i', 'anullsrc=r=24000:cl=mono', '-i', mp3, '-f', 'lavfi', '-t', String(L.after ?? 0.35), '-i', 'anullsrc=r=24000:cl=mono', '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[a]', '-map', '[a]', '-ar', '44100', '-ac', '2', wav]);
  return wav;
}
// un « segment » = une réplique avec ses deux images (bouche fermée / ouverte)
async function renderLine(dir, tag, L, tts, font) {
  const closed = `${dir}/${tag}c.png`, open = `${dir}/${tag}o.png`;
  await dl(L.closed, closed); await dl(L.open || L.closed, open);
  const wav = await lineAudio(dir, tag, L, tts);
  const env = await envelope(wav), mx = Math.max(...env, 1e-4);
  const st = []; let on = false;
  for (let f = 0; f < env.length; f++) { const v = env[f] / mx; if (!on && v > 0.2) on = true; else if (on && v < 0.1) on = false; st.push(on); }
  for (let f = 3; f < st.length; f++) if (st[f] && st[f - 1] && st[f - 2] && st[f - 3]) st[f] = false; // syllabes
  const dur = env.length / FPS;
  let cc = 'ffconcat version 1.0\n', cur = null, r0 = 0;
  const push = (img, n) => { cc += `file '${img}'\nduration ${(n / FPS).toFixed(4)}\n`; };
  st.forEach((s, f) => { const img = s ? open : closed; if (img !== cur) { if (cur) push(cur, f - r0); cur = img; r0 = f; } });
  push(cur || closed, st.length - r0); cc += `file '${cur || closed}'\n`;
  fs.writeFileSync(`${dir}/${tag}.txt`, cc);
  // caméra : lente poussée + légère respiration (oscillation douce)
  const z0 = L.zoom0 ?? 1.0, z1 = L.zoom1 ?? 1.12, cy = L.cy ?? 0.42, n = Math.max(1, Math.round(dur * FPS));
  let vf = `fps=${FPS},scale=1440:2560:force_original_aspect_ratio=increase,crop=1440:2560,` +
    `zoompan=z='${z0}+(${z1}-${z0})*on/${n}+0.006*sin(on/9)':d=1:x='iw/2-(iw/zoom/2)+6*sin(on/23)':y='ih*${cy}-(ih/zoom*${cy})+4*sin(on/17)':s=720x1280:fps=${FPS}`;
  const words = L.text.replace(/[«»"]/g, '').split(/\s+/).filter(Boolean);
  const m = []; for (const w of words) { if (m.length && /^[!?:;…,.]+$/.test(w)) m[m.length - 1] += w; else m.push(w); }
  const speech = Math.max(0.5, dur - 0.25 - (L.after ?? 0.35)), tot = m.reduce((a, w) => a + w.length + 2, 0); let tt = 0.25;
  m.forEach((w, j) => {
    const wd = speech * (w.length + 2) / tot, f = `${dir}/${tag}w${j}.txt`; fs.writeFileSync(f, w.toUpperCase());
    vf += `,drawtext=fontfile=${font}:textfile=${f}:fontsize=76:fontcolor=${L.color || 'white'}:borderw=8:bordercolor=black:x=(w-text_w)/2:y=h*0.66:enable='between(t,${tt.toFixed(2)},${(tt + wd).toFixed(2)})'`;
    tt += wd;
  });
  if (L.who) { const f = `${dir}/${tag}who.txt`; fs.writeFileSync(f, L.who.toUpperCase()); vf += `,drawtext=fontfile=${font}:textfile=${f}:fontsize=34:fontcolor=${L.color || 'white'}:borderw=4:bordercolor=black:x=(w-text_w)/2:y=h*0.62`; }
  if (L.title) { const f = `${dir}/${tag}t.txt`; fs.writeFileSync(f, L.title.toUpperCase()); vf += `,drawtext=fontfile=${font}:textfile=${f}:fontsize=54:fontcolor=0xFFD65C:borderw=6:bordercolor=black:x=(w-text_w)/2:y=h*0.07:enable='between(t,0,3.2)'`; }
  vf += `,fade=t=in:st=0:d=0.18`;
  const out = `${dir}/${tag}.mp4`;
  await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', `${dir}/${tag}.txt`, '-i', wav, '-vf', vf, '-t', dur.toFixed(2), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-shortest', out]);
  return out;
}
async function renderShot(dir, i, shot, tts, font, title) {
  const outs = [];
  for (let k = 0; k < shot.lines.length; k++) {
    const L = { closed: shot.closed, open: shot.open, ...shot.lines[k] };
    if (k === 0 && title) L.title = title;
    outs.push(await renderLine(dir, `s${i}l${k}`, L, tts, font));
  }
  return outs;
}
async function renderEpisode(job, dataDir, tts) {
  const dir = `${dataDir}/${job.id}`; fs.mkdirSync(dir, { recursive: true });
  const font = path.join(__dirname, 'Anton-Regular.ttf');
  const outs = [];
  for (let i = 0; i < job.shots.length; i++) {
    job.state = `voix et animation du plan ${i + 1}/${job.shots.length}`;
    outs.push(...await renderShot(dir, i, job.shots[i], tts, font, i === 0 ? job.title : ''));
  }
  job.state = 'montage final';
  fs.writeFileSync(`${dir}/list.txt`, outs.map(f => `file '${f}'`).join('\n'));
  const final = `${dataDir}/out/${job.id}.mp4`;
  const joined = `${dir}/joined.mp4`;
  await run('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', `${dir}/list.txt`, '-c', 'copy', joined]);
  // nappe musicale douce (accords + pulsation) sous les voix
  const bed = 'aevalsrc=0.05*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.25*t))+0.04*sin(2*PI*277.2*t)+0.035*sin(2*PI*329.6*t)+0.12*sin(2*PI*55*t)*exp(-8*mod(t\\,0.652)):s=44100:c=stereo';
  await run('ffmpeg', ['-y', '-i', joined, '-f', 'lavfi', '-i', bed, '-filter_complex', '[1:a]volume=0.35,lowpass=f=1800[b];[0:a][b]amix=inputs=2:duration=first:normalize=0[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', final]);
  return final;
}
async function frameAt(file, t) {
  const jpg = file + `.${t}.jpg`;
  await run('ffmpeg', ['-y', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=360:-2', jpg]);
  return fs.readFileSync(jpg).toString('base64');
}
module.exports = { renderEpisode, frameAt };
