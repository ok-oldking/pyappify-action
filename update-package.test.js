const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const {
    buildManifest,
    buildUpdatePackages,
    createPackageMeta,
    fileVersion,
    getUpdateConfig,
    githubRepository,
    packageNames,
} = require('./update-package');

function makeApp(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-'));
    for (const [rel, text] of Object.entries(files)) {
        const file = path.join(root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    }
    return root;
}

test('buildManifest hashes app files and skips git data, launcher state and caches', () => {
    const root = makeApp({
        'working/main.py': 'print(1)',
        'working/__pycache__/main.cpython-312.pyc': 'x',
        'python/python.exe': 'exe',
        'repo/HEAD': 'ref',
        'app.json': '{}',
        '.update/full.zip': 'z',
        'update-settings.json': '{}',
        'pyappify-package.json': '{}',
    });
    const files = buildManifest(root);
    assert.deepStrictEqual(Object.keys(files), ['python/python.exe', 'working/main.py']);
    assert.strictEqual(files['working/main.py'].size, 8);
    assert.strictEqual(files['working/main.py'].sha256,
        require('crypto').createHash('sha256').update('print(1)').digest('hex'));
});

test('getUpdateConfig defaults to GitHub and checks sources', () => {
    assert.deepStrictEqual(getUpdateConfig({}, 'o/r'), { sources: [{ type: 'github' }] });
    assert.throws(() => getUpdateConfig({}, ''), /update.sources/);
    assert.throws(() => getUpdateConfig({ update: { sources: [{ type: 'ftp' }] } }, 'o/r'), /type must be/);
    assert.throws(() => getUpdateConfig({ update: { sources: [{ type: 'mirrorchyan' }] } }, 'o/r'), /rid/);
    assert.throws(() => getUpdateConfig({ update: { sources: [{ type: 'http' }] } }, 'o/r'), /url/);
    const profileConfig = getUpdateConfig({ update: { sources: [{ type: 'http', url: 'x' }] } }, 'o/r',
        { update: { sources: [{ type: 'mirrorchyan', rid: 'china' }] } });
    assert.deepStrictEqual(profileConfig.sources, [{ type: 'mirrorchyan', rid: 'china' }]);
    const config = getUpdateConfig({ update: { sources: [{ type: 'MirrorChyan', rid: 'app' }, { url: 'x', type: 'http' }] } }, '');
    assert.deepStrictEqual(config.sources.map(source => source.type), ['mirrorchyan', 'http']);
});

test('names and repositories', () => {
    const names = packageNames('app', 'win32', 'release');
    assert.strictEqual(names.index, 'app-win32-release-update.json');
    assert.strictEqual(names.full('app/v1'), 'app-win32-release-full-app_v1.zip');
    assert.strictEqual(fileVersion('v1.0 beta'), 'v1.0_beta');
    assert.strictEqual(githubRepository('https://github.com/ok-oldking/ok-script-app-update.git'), 'ok-oldking/ok-script-app-update');
    assert.strictEqual(githubRepository('https://cnb.cool/ok-oldking/ok-script-app.git'), '');
});

test('buildUpdatePackages writes the full zip and the index', async () => {
    const app = makeApp({ 'working/main.py': 'v2', 'python/lib.py': 'lib' });
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-'));
    const meta = createPackageMeta({ appName: 'app', profileName: 'p', platform: 'win32', version: 'v1.1.0',
        repository: 'o/r', update: { sources: [{ type: 'github' }] }, files: buildManifest(app) });
    const written = await buildUpdatePackages(archiver, {
        appDir: app, distDir: dist, meta, notes: '- new', log: () => {},
        fullExtra: { 'app.cmd': '@echo off\r\n' },
    });
    assert.deepStrictEqual(written.map(file => path.basename(file)), ['app-win32-p-full-v1.1.0.zip', 'app-win32-p-update.json']);
    assert.ok(fs.existsSync(path.join(app, 'pyappify-package.json')));
    const index = JSON.parse(fs.readFileSync(path.join(dist, 'app-win32-p-update.json'), 'utf8'));
    assert.strictEqual(index.version, 'v1.1.0');
    assert.strictEqual(index.notes, '- new');
    assert.strictEqual(index.full.file, 'app-win32-p-full-v1.1.0.zip');
    assert.match(index.full.sha256, /^[0-9a-f]{64}$/);
    // Laid out like the archive: app files under data/apps/<app>/, the run cmd at the root,
    // outside the file list installs are checked against.
    // Entry names are stored uncompressed in the zip's headers.
    const fullZip = fs.readFileSync(path.join(dist, 'app-win32-p-full-v1.1.0.zip'));
    assert.ok(fullZip.includes('app/data/apps/app/working/main.py'));
    assert.ok(fullZip.includes('app/data/apps/app/pyappify-package.json'));
    assert.ok(fullZip.includes('app/app.cmd'));
    assert.ok(!('app.cmd' in meta.files));
});

test('findPackageUpdateSupport finds pyappify in site-packages or inlined in working', () => {
    const { findPackageUpdateSupport, checkPackageUpdateSupport } = require('./update-package');
    const apply = 'PACKAGE_LAYOUT = 2\n';
    assert.strictEqual(findPackageUpdateSupport(makeApp({ 'python/Lib/site-packages/pyappify/package_apply.py': apply })), 'site-packages');
    assert.strictEqual(findPackageUpdateSupport(makeApp({ 'working/pyappify/package_apply.py': apply })), 'working');
    // 1.0.24-1.0.27 cannot apply packages in a top folder.
    const old = makeApp({ 'python/Lib/site-packages/pyappify/package_apply.py': 'def app_prefix(names):' });
    assert.strictEqual(findPackageUpdateSupport(old), '');
    assert.match(checkPackageUpdateSupport(old), /1.0.28/);
});
