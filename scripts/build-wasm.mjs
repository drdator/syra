// Build the Rust engine (rust/) for WebAssembly and put the module where the web app imports
// it: src/engine/wasm/syra_engine.wasm (git-ignored; built before dev, build and test).
//
// Needs the Rust toolchain with the wasm32-unknown-unknown target:
//   rustup target add wasm32-unknown-unknown
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'rust', 'target', 'wasm');
const built = join(target, 'wasm32-unknown-unknown', 'release', 'syra_engine.wasm');
const out = join(root, 'src', 'engine', 'wasm', 'syra_engine.wasm');

try {
  execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', '--manifest-path', join(root, 'rust', 'Cargo.toml')], {
    stdio: 'inherit',
    env: { ...process.env, CARGO_TARGET_DIR: target },
  });
} catch (err) {
  console.error('\nCould not build the engine for WebAssembly. Is Rust installed, with the wasm32-unknown-unknown target?');
  console.error('  https://rustup.rs  then  rustup target add wasm32-unknown-unknown\n');
  process.exit(typeof err.status === 'number' ? err.status : 1);
}
mkdirSync(dirname(out), { recursive: true });
copyFileSync(built, out);
console.log(`engine: ${out.slice(root.length + 1)} (${Math.round(statSync(out).size / 1024)} kB)`);
