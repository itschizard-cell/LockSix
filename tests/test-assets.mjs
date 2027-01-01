import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('..',import.meta.url));
for (const location of ['public/themes','public/logos']) {
  const dir=path.join(root,location);
  assert.ok(!fs.existsSync(dir)||fs.readdirSync(dir).length===0, `Decorative assets still present: ${location}`);
}
for (const name of fs.readdirSync(path.join(root,'src'))) {
  if (!/\.(ts|css)$/.test(name)) continue;
  const text=fs.readFileSync(path.join(root,'src',name),'utf8');
  assert.doesNotMatch(text,/\/(?:themes|logos)\//,`Old artwork reference in ${name}`);
}
const config=JSON.parse(fs.readFileSync(path.join(root,'src-tauri/tauri.conf.json'),'utf8'));
const icons=[...config.bundle.icon,config.bundle.windows.nsis.installerIcon,config.bundle.windows.nsis.uninstallerIcon];
for(const icon of icons)assert.ok(fs.statSync(path.join(root,'src-tauri',icon)).size>0,`Missing app icon ${icon}`);
console.log('Passed plain-build asset and installer-icon reference checks.');
