const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { fixZipTimes, normalizeLaunchers } = require('./launchers');

// An exe stub, a shebang and a one-file stored zip written at `dosTime`/`dosDate`, like pip's launchers.
function launcher(dosTime, dosDate, body = 'from idna.cli import main\n') {
    const name = Buffer.from('__main__.py');
    const data = Buffer.from(body);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 42);
    const localPart = Buffer.concat([local, name, data]);
    const centralPart = Buffer.concat([central, name]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(centralPart.length, 12);
    eocd.writeUInt32LE(localPart.length, 16);
    return Buffer.concat([Buffer.from('MZ stub'), Buffer.from('#!C:\\a\\python\\python.exe\n'),
        localPart, centralPart, eocd]);
}

function hash(buffer) {
    return 'sha256=' + crypto.createHash('sha256').update(buffer).digest('base64url');
}

test('fixZipTimes makes launchers from different installs identical', () => {
    const first = launcher(0x4a35, 0x5d88);
    const second = launcher(0x52e0, 0x5d88);
    assert.notDeepStrictEqual(first, second);
    assert.strictEqual(fixZipTimes(first), true);
    assert.strictEqual(fixZipTimes(second), true);
    assert.deepStrictEqual(first, second);
    assert.strictEqual(fixZipTimes(first), false);
    assert.strictEqual(fixZipTimes(Buffer.from('not a launcher at all, no zip here')), false);
});

test('normalizeLaunchers rewrites launchers and the RECORD lines hashing them', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launchers-'));
    const scripts = path.join(root, 'Scripts');
    const info = path.join(root, 'Lib', 'site-packages', 'idna-3.20.dist-info');
    fs.mkdirSync(scripts, { recursive: true });
    fs.mkdirSync(info, { recursive: true });
    const original = launcher(0x4a35, 0x5d88);
    fs.writeFileSync(path.join(scripts, 'idna.exe'), original);
    fs.writeFileSync(path.join(scripts, 'tool.bat'), 'echo hi');
    const record = ['idna/__init__.py,sha256=abc,10',
        `../../Scripts/idna.exe,${hash(original)},${original.length}`,
        'idna-3.20.dist-info/RECORD,,', ''].join('\r\n');
    fs.writeFileSync(path.join(info, 'RECORD'), record);

    assert.strictEqual(normalizeLaunchers(root), 1);
    const fixed = fs.readFileSync(path.join(scripts, 'idna.exe'));
    assert.deepStrictEqual(fixed, launcher(0, 0x21));
    const lines = fs.readFileSync(path.join(info, 'RECORD'), 'utf8').split('\r\n');
    assert.strictEqual(lines[0], 'idna/__init__.py,sha256=abc,10');
    assert.strictEqual(lines[1], `../../Scripts/idna.exe,${hash(fixed)},${fixed.length}`);
    assert.strictEqual(lines[2], 'idna-3.20.dist-info/RECORD,,');
    assert.strictEqual(normalizeLaunchers(root), 0);
    assert.strictEqual(normalizeLaunchers(path.join(root, 'missing')), 0);
    fs.rmSync(root, { recursive: true, force: true });
});

test('script paths, hashes and sizes stay identical across staging roots', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'python with spaces '));
    try {
        const outputs = [];
        for (const dir of ['one', 'other build']) {
            const root = path.join(base, dir);
            const scripts = path.join(root, 'Scripts');
            const info = path.join(root, 'Lib', 'site-packages', 'example.dist-info');
            fs.mkdirSync(scripts, { recursive: true });
            fs.mkdirSync(info, { recursive: true });
            const files = ['cli.exe', 'gui.exe', 'dul-upload-pack'];
            for (const file of files) {
                const exe = file === 'gui.exe' ? 'pythonw.exe' : 'python.exe';
                const line = Buffer.from('#!"D:\\' + dir + '\\python\\' + exe + '"\n');
                const binary = launcher(1, 2);
                const data = file.endsWith('.exe') ? Buffer.concat([
                    Buffer.from('<launcher_dir>\\', 'utf16le'), line, binary.subarray(binary.indexOf('PK')),
                ]) : Buffer.concat([line, Buffer.from('print(1)')]);
                fs.writeFileSync(path.join(scripts, file), data);
            }
            const record = path.join(info, 'RECORD');
            fs.writeFileSync(record, files.map(f => '../../Scripts/' + f + ',sha256=abc,1').join('\n'));
            assert.equal(normalizeLaunchers(root), 3);
            assert.equal(normalizeLaunchers(root), 0);
            const lines = fs.readFileSync(record, 'utf8');
            for (const f of files) {
                const data = fs.readFileSync(path.join(scripts, f));
                assert.ok(lines.includes('../../Scripts/' + f + ',' + hash(data) + ',' + data.length));
                assert.ok(!data.includes('D:\\'));
                if (f.endsWith('.exe')) assert.ok(data.includes('<launcher_dir>\\..\\' + (f === 'gui.exe' ? 'pythonw.exe' : 'python.exe')));
            }
            outputs.push(lines);
        }
        assert.equal(outputs[0], outputs[1]);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
