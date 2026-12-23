// Windows：把应用图标和产品名写进 .exe（p1c design.md 决策 13）。
// win.signAndEditExecutable 为 false，electron-builder 不改 exe 的资源，exe 里还是 Electron 的图标和版本信息；
// 这里用纯 JS 的 resedit 改：图标换成 build/icon.ico，版本信息的 ProductName、FileDescription 换成产品名。
// Mac 不构建（决策 13），这里只处理 Windows。
const fs = require('fs');
const path = require('path');

exports.default = async function afterPack(ctx) {
  if (ctx.electronPlatformName !== 'win32') return;
  const ResEdit = await import('resedit');
  const productName = ctx.packager.appInfo.productName;
  const exeName = `${ctx.packager.appInfo.productFilename}.exe`;
  const exe = path.join(ctx.appOutDir, exeName);
  const pe = ResEdit.NtExecutable.from(fs.readFileSync(exe), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(pe);

  // 图标：沿用 exe 里原来那组图标的编号和语言，只换内容
  const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(__dirname, 'icon.ico')));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const id = groups.length ? groups[0].id : 1;
  const lang = groups.length ? groups[0].lang : 1033;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, id, lang, ico.icons.map((i) => i.data));

  // 版本信息：每种语言的字符串表都改
  const infos = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (infos.length === 0) throw new Error(`${exeName} 里没有版本信息`);
  for (const vi of infos) {
    for (const l of vi.getAllLanguagesForStringValues()) {
      vi.setStringValues(l, { ProductName: productName, FileDescription: productName, InternalName: productName, OriginalFilename: exeName });
    }
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(pe);
  fs.writeFileSync(exe, Buffer.from(pe.generate()));
  console.log(`  • 已把图标（${ico.icons.length} 个尺寸）和产品名 ${productName} 写进 ${exeName}`);
};
