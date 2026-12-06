/**
 * Writes public/licenses.txt: the licence notices of the open-source software that ships inside
 * SYRA (the web app and the iOS app), as its Help sheet shows them. Run it after a dependency
 * changes: `node scripts/licenses.mjs`. It stops if the engine links a crate it does not know.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Crates whose code is in the engine, and those that only run while it is built. */
const SHIPPED = ['libm', 'serde', 'serde_core', 'serde_json', 'itoa', 'memchr', 'zmij'];
const BUILD_ONLY = ['serde_derive', 'proc-macro2', 'quote', 'syn', 'unicode-ident'];

const MIT = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

function licenceIn(dir) {
  for (const name of ['LICENSE-MIT', 'LICENSE-MIT.md', 'LICENSE.txt', 'LICENSE', 'LICENSE.md', 'LICENSE-APACHE']) {
    if (existsSync(join(dir, name))) return readFileSync(join(dir, name), 'utf8').trim();
  }
  throw new Error(`no licence file in ${dir}`);
}

const parts = [];
const add = (name, what, text) => parts.push(`${name}\n${what}\n\n${text}`);

for (const pkg of ['solid-js', '@fontsource-variable/archivo']) {
  const dir = join(root, 'node_modules', pkg);
  const { version, license } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  add(`${pkg} ${version}`, pkg === 'solid-js' ? `The user interface library. ${license}.` : `The typeface, Archivo. ${license}.`, licenceIn(dir));
}

add('Phosphor Icons 2.1.1', 'The icons. MIT.', MIT('2023 Phosphor Icons'));

const metadata = JSON.parse(
  execFileSync('cargo', ['metadata', '--format-version', '1', '--manifest-path', join(root, 'rust', 'Cargo.toml')], { maxBuffer: 1 << 26 }).toString(),
);
const linked = execFileSync('cargo', ['tree', '--manifest-path', join(root, 'rust', 'Cargo.toml'), '--prefix', 'none', '-e', 'normal'])
  .toString()
  .split('\n')
  .map((line) => line.split(' ')[0])
  .filter((name) => name && name !== 'syra-engine');
const unknown = [...new Set(linked)].filter((name) => !SHIPPED.includes(name) && !BUILD_ONLY.includes(name));
if (unknown.length > 0) throw new Error(`crates this script does not know (add them to SHIPPED or BUILD_ONLY): ${unknown.join(', ')}`);

const resolved = new Set(metadata.resolve.nodes.map((n) => n.id));
for (const name of SHIPPED) {
  const pkg = metadata.packages.find((p) => p.name === name && resolved.has(p.id));
  if (!pkg) throw new Error(`crate ${name} is not among the engine's dependencies`);
  add(`${name} ${pkg.version}`, `Part of the audio engine (Rust). ${pkg.license}.`, licenceIn(dirname(pkg.manifest_path)));
}

add(
  'The Rust standard library',
  'Part of the audio engine. MIT OR Apache-2.0.',
  `${MIT('The Rust Project Contributors')}`,
);

const line = `\n\n${'-'.repeat(78)}\n\n`;
const text = `SYRA is built with the open-source software below. Thank you to everyone who made it.${line}${parts.join(line)}\n`;
writeFileSync(join(root, 'public', 'licenses.txt'), text);
console.log(`licences: public/licenses.txt (${parts.length} notices, ${Math.round(text.length / 1024)} kB)`);
