// node render.cjs <width> <height> <out.mp4>          the film, without sound (START and END pick frames, to render in parts)
// TIMES=3,8 node render.cjs <width> <height> <name> stills   single frames as <name>-<t>.jpg
const { chromium } = require('playwright'), { spawn } = require('child_process'), fs = require('fs'), path = require('path')
const [w, h, out, mode] = process.argv.slice(2), FPS = 30
;(async () => {
  const browser = await chromium.launch({ args: ['--allow-file-access-from-files'] })
  const page = await browser.newPage({ viewport: { width: +w, height: +h } })
  page.on('pageerror', (e) => { console.error(e.message); process.exitCode = 1 })
  await page.goto('file://' + path.join(__dirname, 'teaser.html') + `?w=${w}&h=${h}&norender`)
  await page.evaluate(() => window.READY)
  const total = Math.round((await page.evaluate(() => window.DUR)) * FPS)
  const frame = async (t) => Buffer.from((await page.evaluate((t) => { window.draw(t); return document.getElementById('c').toDataURL('image/jpeg', 0.95) }, t)).split(',')[1], 'base64')
  if (mode === 'stills') for (const t of process.env.TIMES.split(',')) fs.writeFileSync(`${out}-${t}.jpg`, await frame(+t))
  else {
    const ff = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-crf', '19', '-preset', 'medium', out], { stdio: ['pipe', 'inherit', 'inherit'] })
    const done = new Promise((r) => ff.on('close', r))
    for (let i = +(process.env.START || 0); i < Math.min(+(process.env.END || total), total); i++) if (!ff.stdin.write(await frame(i / FPS))) await new Promise((r) => ff.stdin.once('drain', r))
    ff.stdin.end(); if (await done) process.exitCode = 1
  }
  await browser.close()
})()
