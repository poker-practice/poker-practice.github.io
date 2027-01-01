// Build the live solver (solver/, Rust) to WebAssembly and copy it to
// src/bot/generated/live_solver.wasm (gitignored), where the app imports it.
// Runs before `dev`, `build` and `test`. Cargo runs inside solver/ so rustup
// picks up solver/rust-toolchain.toml (the pinned version and the wasm32
// target).
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const local = join(homedir(), '.cargo', 'bin', 'cargo');
const cargo = spawnSync('cargo', ['--version']).status === 0 ? 'cargo' : local;
if (cargo === local && !existsSync(local)) {
  console.error('build-solver: cargo not found. Install Rust with rustup (https://rustup.rs).');
  process.exit(1);
}
const r = spawnSync(cargo, ['build', '--release', '--target', 'wasm32-unknown-unknown'], { cwd: join(root, 'solver'), stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status ?? 1);
mkdirSync(join(root, 'src/bot/generated'), { recursive: true });
copyFileSync(join(root, 'solver/target/wasm32-unknown-unknown/release/live_solver.wasm'), join(root, 'src/bot/generated/live_solver.wasm'));
