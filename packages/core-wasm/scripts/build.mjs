import { execFileSync } from 'node:child_process';

function hasTool(name) {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

if (!hasTool('wasm-pack')) {
  console.log('wasm-pack is not installed — skipping .wasm bundle build.');
  console.log('To compile .wasm bundles, install: cargo install wasm-pack && rustup target add wasm32-unknown-unknown');
  process.exit(0);
}

execFileSync('wasm-pack', ['build', '--target', 'web', '--out-dir', 'pkg/web', '--', '--features', 'wasm'], {
  stdio: 'inherit',
});
execFileSync('wasm-pack', ['build', '--target', 'nodejs', '--out-dir', 'pkg/node', '--', '--features', 'wasm'], {
  stdio: 'inherit',
});
