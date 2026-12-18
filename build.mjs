import { build } from 'esbuild'; import fs from 'node:fs';
fs.mkdirSync('www/fonts', { recursive: true });
await build({ entryPoints: ['src/backend.js'], bundle: true, minify: true, format: 'iife', target: 'es2021', outfile: 'www/backend.js', logLevel: 'error' });
let css = '';
for (const [pkg, fam] of [['readex-pro', 'Readex Pro'], ['baloo-bhaijaan-2', 'Baloo Bhaijaan 2']]) for (const [set, range] of [['arabic', 'U+0600-06FF,U+0750-077F,U+200C-200E,U+FB50-FDFF,U+FE70-FEFC'], ['latin', 'U+0000-00FF,U+2000-206F']]) {
  const f = `${pkg}-${set}-wght-normal.woff2`; fs.copyFileSync(`node_modules/@fontsource-variable/${pkg}/files/${f}`, 'www/fonts/' + f);
  css += `@font-face{font-family:"${fam}";font-weight:200 800;font-display:swap;src:url(fonts/${f}) format("woff2");unicode-range:${range}}\n`; }
const stamp = Date.now().toString(36);
let h = fs.readFileSync('src/app.html', 'utf8');
const must = (a, b) => { if (!h.includes(a)) throw Error('missing ' + a); h = h.replace(a, () => b); };
h = h.replace(/<link rel="stylesheet" href="https:\/\/fonts[^>]+>/, '').replace(/<meta name="claude:search"[^>]+>/, '').replace('<title>تطبيق المجلس</title>', '<title>المجلس</title>');
must('initial-scale=1">', `initial-scale=1,viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'self';script-src 'self' 'unsafe-inline';style-src 'self' 'unsafe-inline';img-src 'self' data: blob:;media-src 'self' data: blob:;font-src 'self';connect-src 'self' https://*.supabase.co wss://*.supabase.co http://127.0.0.1:* ws://127.0.0.1:*;object-src 'none';base-uri 'none';form-action 'none'">
<meta name="referrer" content="no-referrer"><meta name="theme-color" content="#f3e9dc">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="المجلس"><meta name="robots" content="noindex">
<link rel="manifest" href="manifest.webmanifest"><link rel="apple-touch-icon" href="icon-180.png"><link rel="icon" href="icon-192.png">
<style>${css}</style>`);
must('<div id="app">', `<style>${fs.readFileSync('src/auth.css', 'utf8')}</style>\n<div id="app">`);
must('<script>\n{\nconst $', `<script src="config.js"></script><script src="backend.js"></script>\n<script>\n{\nconst $`);
fs.writeFileSync('www/index.html', h); fs.copyFileSync('src/config.js', 'www/config.js');
fs.writeFileSync('www/manifest.webmanifest', JSON.stringify({ name: 'المجلس', short_name: 'المجلس', lang: 'ar', dir: 'rtl', start_url: './', scope: './', display: 'standalone', background_color: '#f3e9dc', theme_color: '#f3e9dc', icons: [{ src: 'icon-192.png', sizes: '192x192', type: 'image/png' }, { src: 'icon-512.png', sizes: '512x512', type: 'image/png' }, { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] }));
fs.writeFileSync('www/sw.js', `const C='m-${stamp}',F=['./','index.html','config.js','backend.js','icon-192.png',${fs.readdirSync('www/fonts').map(f => `'fonts/${f}'`)}];
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(F)).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||u.origin!==location.origin)return;e.respondWith(fetch(e.request).then(r=>{if(r.ok){const c=r.clone();caches.open(C).then(x=>x.put(e.request,c))}return r}).catch(()=>caches.match(e.request,{ignoreSearch:true})))});
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil(clients.matchAll({type:'window'}).then(l=>l[0]?l[0].focus():clients.openWindow('./')))});`);
for (const f of fs.readdirSync('public-assets')) fs.copyFileSync('public-assets/' + f, 'www/' + f);
console.log('www ready');
