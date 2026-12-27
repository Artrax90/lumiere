const { execSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const os = require('os');
const rootDir = path.resolve(__dirname, '..');
const tizenV2Dir = path.join(rootDir, 'front/tizen_v2');
const tizenCli = 'C:\\tizen-studio\\tools\\ide\\bin\\tizen.bat';
const sdbCli = 'C:\\tizen-studio\\tools\\sdb.exe';
const profileName = 'LumiereSamsungProfile';

console.log('==================================================');
console.log('         BUILDING SAMSUNG TIZEN WGT V2            ');
console.log('==================================================');

if (!fs.existsSync(tizenV2Dir)) {
  console.error('[✖] tizen_v2 directory not found at:', tizenV2Dir);
  process.exit(1);
}

// 1. Copy source files to a clean staging directory (prevents recursive *.wgt nesting)
const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumiere-tizen-v2-'));
function copyClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const name = entry.name;
    if (
      name.endsWith('.wgt') ||
      name.endsWith('.wgt.bak') ||
      name === '.manifest.tmp' ||
      name === '.DS_Store' ||
      name === 'Thumbs.db'
    ) {
      continue;
    }
    const srcPath = path.join(src, name);
    const dstPath = path.join(dst, name);
    if (entry.isDirectory()) {
      copyClean(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

let pkgRes;
const stagedWgt = path.join(stageDir, 'Lumiere_v2.wgt');
const builtWgt = path.join(tizenV2Dir, 'Lumiere_v2.wgt');

try {
  copyClean(tizenV2Dir, stageDir);
  console.log(`Running: ${tizenCli} package -t wgt -s ${profileName} -- "${stageDir}"`);
  pkgRes = spawnSync(tizenCli, ['package', '-t', 'wgt', '-s', profileName, '--', stageDir], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: true,
  });

  if (pkgRes.status !== 0) {
    console.error('[✖] Tizen packaging failed with status:', pkgRes.status);
    process.exit(pkgRes.status || 1);
  }

  if (!fs.existsSync(stagedWgt)) {
    console.error('[✖] Built WGT not found at:', stagedWgt);
    process.exit(1);
  }

  fs.copyFileSync(stagedWgt, builtWgt);
} finally {
  try {
    fs.rmSync(stageDir, { recursive: true, force: true });
  } catch {}
}

const wgtSizeMb = (fs.statSync(builtWgt).size / (1024 * 1024)).toFixed(2);
console.log(`[✔] Build successful! Produced WGT (${wgtSizeMb} MB): ${builtWgt}`);

// 2. Copy artifacts
const dests = [
  path.join(rootDir, 'Lumiere_v2.wgt'),
  path.join(rootDir, 'back/public/Lumiere_v2.wgt'),
  path.join(rootDir, 'back/public/tv/Lumiere_v2.wgt'),
];

for (const dest of dests) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(builtWgt, dest);
  console.log(`[✔] Copied to: ${path.relative(rootDir, dest)}`);
}

// 3. Sync to Server
console.log('\n--- Syncing to Server Container ---');
try {
  const syncScript = path.join(__dirname, 'sync_tizen_v2.cjs');
  if (fs.existsSync(syncScript)) {
    require(syncScript);
  }
} catch (err) {
  console.warn('[!] Server sync notice:', err.message);
}

// 4. Check for Connected Samsung TVs via SDB
console.log('\n--- Checking for Connected Samsung TV Devices ---');
if (fs.existsSync(sdbCli)) {
  try {
    const devicesOutput = execSync(`"${sdbCli}" devices`, { encoding: 'utf8', timeout: 10000 });
    const lines = devicesOutput.split('\n').filter(l => l.trim().length > 0 && !l.startsWith('List of'));
    const connectedDevices = lines
      .map(l => l.split('\t')[0].trim())
      .filter(id => id.length > 0 && !id.includes('offline'));

    if (connectedDevices.length > 0) {
      console.log(`Found ${connectedDevices.length} connected device(s): ${connectedDevices.join(', ')}`);
      for (const dev of connectedDevices) {
        console.log(`Closing and uninstalling previous Lumiere_v2 instance on device ${dev}...`);
        try {
          execSync(`"${tizenCli}" uninstall -p 6DD6uEqKQ2.LumiereV2 -t UE50TU8500UXRU`, {
            stdio: 'ignore',
            timeout: 20000,
          });
        } catch (unErr) {}

        console.log(`Installing Lumiere_v2.wgt on device ${dev}...`);
        try {
          execSync(`"${tizenCli}" install -s ${dev} --name Lumiere_v2.wgt -- "${tizenV2Dir}"`, {
            stdio: 'inherit',
            timeout: 60000,
          });
          console.log(`[✔] Installed successfully on ${dev}`);

          console.log(`Launching fresh Lumiere_v2 on device ${dev}...`);
          try {
            execSync(`"${tizenCli}" run -p 6DD6uEqKQ2.LumiereV2 -s ${dev}`, {
              stdio: 'inherit',
              timeout: 20000,
            });
            console.log(`[✔] Launched successfully on ${dev}`);
          } catch (runErr) {
            console.warn(`[!] Run notice:`, runErr.message);
          }
        } catch (installErr) {
          console.warn(`[!] Install notice on ${dev}:`, installErr.message);
        }
      }
    } else {
      console.log('No SDB devices currently connected.');
    }
  } catch (sdbErr) {
    console.warn('[!] SDB command note:', sdbErr.message);
  }
} else {
  console.log('SDB not found at', sdbCli);
}

console.log('\n==================================================');
console.log('  ГОТОВО! Samsung Tizen V2 WGT собран и обновлён! ');
console.log('==================================================');

