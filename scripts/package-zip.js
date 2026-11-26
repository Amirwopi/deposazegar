const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const projectRoot = path.resolve(__dirname, '..');
const sourceDir = path.join(projectRoot, 'public_html_ready');
const outputZipPath = path.join(projectRoot, 'public_html_ready.zip');

if (!fs.existsSync(sourceDir)) {
  throw new Error('public_html_ready/ does not exist. Run npm run build first.');
}

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[i] = c >>> 0;
}

const crc32 = (buffer) => {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const toDosDateTime = (date) => {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0x0f) << 5)
    | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
};

const getUnixExternalAttr = (relPath, isDirectory) => {
  if (isDirectory) {
    return ((0o040755 << 16) | 0x10) >>> 0;
  }
  const fileMode = relPath === 'storage/.admin-setup-token' ? 0o100600 : 0o100644;
  return (fileMode << 16) >>> 0;
};

const collectEntries = (dir, prefix = '') => {
  const dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const entries = [];
  for (const dirent of dirents) {
    const fullPath = path.join(dir, dirent.name);
    const relPath = prefix ? `${prefix}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) {
      entries.push({ fullPath, relPath: `${relPath}/`, isDirectory: true });
      entries.push(...collectEntries(fullPath, relPath));
    } else if (dirent.isFile()) {
      entries.push({ fullPath, relPath, isDirectory: false });
    }
  }
  return entries;
};

const createZipArchive = (dirPath, zipPath) => {
  const entries = collectEntries(dirPath);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let fileCount = 0;
  let dirCount = 0;

  for (const entry of entries) {
    const stat = fs.statSync(entry.fullPath);
    const { dosTime, dosDate } = toDosDateTime(stat.mtime);
    const nameBuf = Buffer.from(entry.relPath, 'utf8');
    const rawData = entry.isDirectory ? Buffer.alloc(0) : fs.readFileSync(entry.fullPath);
    const crc = entry.isDirectory ? 0 : crc32(rawData);

    let payload = rawData;
    let method = 0;
    if (!entry.isDirectory && rawData.length > 0) {
      const compressedData = zlib.deflateRawSync(rawData, { level: 9 });
      if (compressedData.length < rawData.length) {
        payload = compressedData;
        method = 8;
      }
    }

    const externalAttr = getUnixExternalAttr(entry.relPath, entry.isDirectory);
    if ((externalAttr >>> 16) === 0) {
      throw new Error(`Refusing to write zero POSIX permissions for ${entry.relPath}`);
    }
    if (entry.isDirectory) {
      dirCount += 1;
    } else {
      fileCount += 1;
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(zipPath, Buffer.concat([...localParts, centralDir, eocd]));
  return { totalEntries: entries.length, fileCount, dirCount };
};

const { fileCount, dirCount } = createZipArchive(sourceDir, outputZipPath);
const sizeMb = (fs.statSync(outputZipPath).size / (1024 * 1024)).toFixed(2);
console.log(`Created cPanel-ready archive: public_html_ready.zip (${fileCount} files, ${dirCount} dirs, ${sizeMb} MB).`);
