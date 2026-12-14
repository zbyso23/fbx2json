// Builds dist/fbx2json.html: bundles src/app.js with three.js (and its addons) into one classic
// script and inlines it into src/index.html. The result needs no server, CDN or module loading,
// so it runs from file://. Usage: npm install && npm run build
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const minify = !process.argv.includes('--dev');
const res = await build({
  entryPoints: ['src/app.js'], bundle: true, format: 'iife', write: false, minify, legalComments: 'none',
  target: ['es2020'], charset: 'utf8',
});
const js = res.outputFiles[0].text.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
const three = JSON.parse(readFileSync('node_modules/three/package.json', 'utf8')).version;
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const banner = `/* fbx2json ${pkg.version} · three.js ${three} (MIT, (c) three.js authors) incl. FBXLoader, SkeletonUtils, OrbitControls, fflate (MIT) */\n`;
const html = readFileSync('src/index.html', 'utf8');
const i = html.indexOf('/*BUNDLE*/');
if (i < 0) throw new Error('placeholder /*BUNDLE*/ missing in src/index.html');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/fbx2json.html', html.slice(0, i) + banner + js + html.slice(i + '/*BUNDLE*/'.length));
console.log('dist/fbx2json.html', (Buffer.byteLength(html) + js.length) / 1024 | 0, 'kB, three', three);
