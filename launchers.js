const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// pip's console script launchers (python/Scripts/*.exe) are an exe stub, a
// shebang line and a zip holding __main__.py. The zip records the install
// time, so every build changes every launcher and the dist-info RECORD files
// that hash them, and update packages carry them all. Giving the zip entries
// a fixed time makes unchanged launchers identical from build to build.

const FIXED_DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const FIXED_DOS_TIME = 0;
const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

// Set every entry time in the zip at the end of `buffer`; true when it changed.
function fixZipTimes(buffer) {
    const min = Math.max(0, buffer.length - 0xffff - 22);
    let eocd = -1;
    for (let i = buffer.length - 22; i >= min; i--) {
        if (buffer.readUInt32LE(i) === EOCD) { eocd = i; break; }
    }
    if (eocd < 0) return false;
    const count = buffer.readUInt16LE(eocd + 10);
    const cdSize = buffer.readUInt32LE(eocd + 12);
    const cdOffset = buffer.readUInt32LE(eocd + 16);
    // Offsets count from the zip's start, which follows the stub and shebang.
    const zipStart = eocd - cdSize - cdOffset;
    if (zipStart < 0) return false;
    let changed = false;
    const setTime = (timeAt) => {
        if (buffer.readUInt16LE(timeAt) !== FIXED_DOS_TIME || buffer.readUInt16LE(timeAt + 2) !== FIXED_DOS_DATE) {
            buffer.writeUInt16LE(FIXED_DOS_TIME, timeAt);
            buffer.writeUInt16LE(FIXED_DOS_DATE, timeAt + 2);
            changed = true;
        }
    };
    let at = zipStart + cdOffset;
    for (let n = 0; n < count; n++) {
        if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== CENTRAL) return changed;
        const local = zipStart + buffer.readUInt32LE(at + 42);
        if (local + 30 <= buffer.length && buffer.readUInt32LE(local) === LOCAL) {
            setTime(at + 12);
            setTime(local + 10);
        }
        at += 46 + buffer.readUInt16LE(at + 28) + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
    }
    return changed;
}

function recordHash(buffer) {
    return 'sha256=' + crypto.createHash('sha256').update(buffer).digest('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sitePackagesDirs(pythonDir) {
    return [path.join(pythonDir, 'Lib', 'site-packages')].concat(
        fs.existsSync(path.join(pythonDir, 'lib'))
            ? fs.readdirSync(path.join(pythonDir, 'lib'))
                .filter(name => name.startsWith('python'))
                .map(name => path.join(pythonDir, 'lib', name, 'site-packages'))
            : [],
    ).filter(dir => fs.existsSync(dir));
}

// Recent distlib stubs resolve <launcher_dir> relative to the EXE, even
// when the process starts in a different directory. Leave other stubs alone.
function relocate(buffer, binary) {
    let start = 0;
    if (binary) {
        if (!buffer.includes(Buffer.from('<launcher_dir>\\', 'utf16le'))) return buffer;
        const zip = buffer.indexOf(Buffer.from('PK\x03\x04', 'latin1'));
        if (zip < 0) return buffer;
        start = buffer.lastIndexOf('#!', zip);
        if (start < 0 || buffer.indexOf(10, start) !== zip - 1) return buffer;
    } else if (buffer[0] !== 35 || buffer[1] !== 33) return buffer;
    const end = buffer.indexOf(10, start);
    if (end < 0 || end - start > 32768) return buffer;
    const line = buffer.toString('utf8', start, end);
    const match = /^#!"?(?:[a-z]:[\\/]|\\\\)[^\r\n"]*[\\/](pythonw?\.exe)"?([ \t].*)?\r?$/i.exec(line);
    if (!match) return buffer;
    const exe = match[1].toLowerCase();
    const interpreter = binary ? '<launcher_dir>\\..\\' + exe : '/usr/bin/env ' + exe.slice(0, -4);
    return Buffer.concat([buffer.subarray(0, start), Buffer.from('#!' + interpreter + (match[2] || '')), buffer.subarray(end)]);
}

// Fix the zip times of python/Scripts/*.exe launchers and the RECORD lines
// that hash them. Returns how many launchers changed.
function normalizeLaunchers(pythonDir) {
    const scriptsDir = path.join(pythonDir, 'Scripts');
    if (!fs.existsSync(scriptsDir)) return 0;
    const hashes = new Map();
    for (const name of fs.readdirSync(scriptsDir)) {
        const binary = name.toLowerCase().endsWith('.exe');
        const file = path.join(scriptsDir, name);
        if (!fs.statSync(file).isFile()) continue;
        const buffer = fs.readFileSync(file);
        const fixed = binary && fixZipTimes(buffer);
        const output = relocate(buffer, binary);
        if (!fixed && output === buffer) continue;
        fs.writeFileSync(file, output);
        hashes.set(path.resolve(file).toLowerCase(), [recordHash(output), String(output.length)]);
    }
    if (!hashes.size) return 0;
    for (const site of sitePackagesDirs(pythonDir)) {
        for (const name of fs.readdirSync(site)) {
            const record = path.join(site, name, 'RECORD');
            if (!name.endsWith('.dist-info') || !fs.existsSync(record)) continue;
            const text = fs.readFileSync(record, 'utf8');
            let edited = false;
            const lines = text.split('\n').map(line => {
                const parts = line.replace(/\r$/, '').split(',');
                if (parts.length < 3) return line;
                const hash = hashes.get(path.resolve(site, parts[0]).toLowerCase());
                if (!hash || (parts[1] === hash[0] && parts[2] === hash[1])) return line;
                edited = true;
                return [parts[0], ...hash].join(',') + (line.endsWith('\r') ? '\r' : '');
            });
            if (edited) fs.writeFileSync(record, lines.join('\n'));
        }
    }
    return hashes.size;
}

module.exports = { fixZipTimes, normalizeLaunchers };
