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
    diffManifests,
    fetchBaseMetasFromGithub,
    fileVersion,
    getDeltaCount,
    getDeltaMaxRatio,
    getUpdateConfig,
    githubRepository,
    packageNames,
    readBaseMetasFromDir,
    selectBaseVersions,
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

test('diffManifests writes MirrorChyan changes.json keys', () => {
    const a = { size: 1, sha256: 'a' };
    const b = { size: 1, sha256: 'b' };
    const changes = diffManifests(
        { 'working/main.py': a, 'working/old/x.py': a, 'python/same.py': a },
        { 'working/main.py': b, 'working/new/y.py': a, 'python/same.py': a },
    );
    assert.deepStrictEqual(changes, {
        added: ['working/new/y.py'],
        modified: ['pyappify-package.json', 'working/main.py'],
        deleted: ['working/old/x.py'],
        added_dir: ['working/new'],
        deleted_dir: ['working/old'],
    });
});

test('selectBaseVersions takes earlier releases, or prereleases for a prerelease', () => {
    const versions = ['v1.0.0', 'v1.1.0', 'v1.2.0-beta.1', 'v1.2.0', 'v1.3.0', 'v0.9.0'];
    assert.deepStrictEqual(selectBaseVersions(versions, 'v1.2.0', 2), ['v1.1.0', 'v1.0.0']);
    assert.deepStrictEqual(selectBaseVersions(versions, 'v1.3.0-beta.1', 2), ['v1.2.0', 'v1.2.0-beta.1']);
    assert.deepStrictEqual(selectBaseVersions(versions, 'not-a-version', 2), []);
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

test('names, repositories and numeric inputs', () => {
    const names = packageNames('app', 'win32', 'release');
    assert.strictEqual(names.index, 'app-win32-release-update.json');
    assert.strictEqual(names.delta('app/v1', 'v2'), 'app-win32-release-delta-app_v1-v2.zip');
    assert.strictEqual(fileVersion('v1.0 beta'), 'v1.0_beta');
    assert.strictEqual(githubRepository('https://github.com/ok-oldking/ok-script-app-update.git'), 'ok-oldking/ok-script-app-update');
    assert.strictEqual(githubRepository('https://cnb.cool/ok-oldking/ok-script-app.git'), '');
    assert.strictEqual(getDeltaCount(''), 1);
    assert.strictEqual(getDeltaCount('0'), 0);
    assert.throws(() => getDeltaCount('-1'));
    assert.strictEqual(getDeltaMaxRatio(''), 0.7);
    assert.throws(() => getDeltaMaxRatio('2'));
});

test('buildUpdatePackages writes the meta, a full zip, an incremental zip and the index', async () => {
    const lib = require('crypto').randomBytes(20000).toString('hex');
    const v1 = makeApp({ 'working/main.py': 'v1', 'working/gone.py': 'g', 'python/lib.py': lib });
    const v2 = makeApp({ 'working/main.py': 'v2', 'working/new.py': 'n', 'python/lib.py': lib });
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-'));
    const meta1 = createPackageMeta({ appName: 'app', profileName: 'p', platform: 'win32', version: 'v1.0.0',
        repository: 'o/r', update: { sources: [{ type: 'github' }] }, files: buildManifest(v1) });
    const meta2 = createPackageMeta({ appName: 'app', profileName: 'p', platform: 'win32', version: 'v1.1.0',
        repository: 'o/r', update: { sources: [{ type: 'github' }] }, files: buildManifest(v2) });
    const logs = [];
    const written = await buildUpdatePackages(archiver, {
        appDir: v2, distDir: dist, meta: meta2, baseMetas: { 'v1.0.0': meta1, 'v2.0.0': meta1 },
        notes: '- new', deltaCount: 3, deltaMaxRatio: 0.7, log: message => logs.push(message),
        fullExtra: { 'app.cmd': '@echo off\r\n' },
    });
    assert.deepStrictEqual(written.map(file => path.basename(file)), [
        'app-win32-p-package-v1.1.0.json', 'app-win32-p-full-v1.1.0.zip',
        'app-win32-p-delta-v1.0.0-v1.1.0.zip', 'app-win32-p-update.json',
    ]);
    assert.ok(fs.existsSync(path.join(v2, 'pyappify-package.json')));
    const index = JSON.parse(fs.readFileSync(path.join(dist, 'app-win32-p-update.json'), 'utf8'));
    assert.strictEqual(index.version, 'v1.1.0');
    assert.strictEqual(index.notes, '- new');
    assert.strictEqual(index.full.file, 'app-win32-p-full-v1.1.0.zip');
    assert.deepStrictEqual(index.deltas.map(delta => delta.from), ['v1.0.0']);
    assert.match(index.deltas[0].sha256, /^[0-9a-f]{64}$/);
    // The incremental zip is far smaller: python/lib.py did not change.
    assert.ok(index.deltas[0].size < index.full.size);
    assert.deepStrictEqual(readBaseMetasFromDir(dist, packageNames('app', 'win32', 'p'))['v1.1.0'].version, 'v1.1.0');
    // Laid out like the archive: app files under data/apps/<app>/, the run cmd at the root of the
    // full zip only, outside the file list installs are checked against.
    // Entry names are stored uncompressed in the zip's headers.
    const fullZip = fs.readFileSync(path.join(dist, 'app-win32-p-full-v1.1.0.zip'));
    assert.ok(fullZip.includes('data/apps/app/working/main.py'));
    assert.ok(fullZip.includes('data/apps/app/pyappify-package.json'));
    assert.ok(fullZip.includes('app.cmd'));
    assert.ok(!('app.cmd' in meta2.files));
    const deltaZip = fs.readFileSync(path.join(dist, 'app-win32-p-delta-v1.0.0-v1.1.0.zip'));
    assert.ok(deltaZip.includes('data/apps/app/working/new.py'));
    assert.ok(!deltaZip.includes('app.cmd'));
});

test('buildUpdatePackages skips an incremental package that changes most files', async () => {
    const v1 = makeApp({ 'working/a.py': 'a'.repeat(100) });
    const v2 = makeApp({ 'working/a.py': 'b'.repeat(100) });
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-'));
    const meta = files => createPackageMeta({ appName: 'app', profileName: 'p', platform: 'win32', version: 'v2',
        repository: '', update: { sources: [] }, files });
    const logs = [];
    await buildUpdatePackages(archiver, {
        appDir: v2, distDir: dist, meta: meta(buildManifest(v2)), baseMetas: { v1: { ...meta(buildManifest(v1)), version: 'v1' } },
        notes: '', deltaCount: 3, deltaMaxRatio: 0.7, log: message => logs.push(message),
    });
    const index = JSON.parse(fs.readFileSync(path.join(dist, 'app-win32-p-update.json'), 'utf8'));
    assert.deepStrictEqual(index.deltas, []);
    assert.ok(logs.some(message => message.includes('Skipping the incremental package from v1')));
});

test('fetchBaseMetasFromGithub downloads the package lists of earlier releases', async () => {
    const names = packageNames('app', 'win32', 'p');
    const requests = [];
    const fetchImpl = async (url, options) => {
        requests.push({ url, auth: options.headers.Authorization });
        if (url.includes('/releases?')) {
            return { ok: true, json: async () => [
                { tag_name: 'v1.0.0', assets: [{ name: names.meta('v1.0.0'), browser_download_url: 'https://dl/v1' }] },
                { tag_name: 'v0.9.0', assets: [] },
                { tag_name: 'v1.1.0', draft: true, assets: [{ name: names.meta('v1.1.0'), browser_download_url: 'https://dl/v11' }] },
            ] };
        }
        return { ok: true, json: async () => ({ version: 'v1.0.0', files: {} }) };
    };
    const metas = await fetchBaseMetasFromGithub(fetchImpl, 'o/r', 'tok', names, 'v1.2.0', 3, () => {});
    assert.deepStrictEqual(Object.keys(metas), ['v1.0.0']);
    assert.strictEqual(requests[0].auth, 'Bearer tok');
    assert.strictEqual(requests[1].url, 'https://dl/v1');
    assert.strictEqual(requests[1].auth, undefined);
});

test('findPackageUpdateSupport finds pyappify in site-packages or inlined in working', () => {
    const { findPackageUpdateSupport, checkPackageUpdateSupport } = require('./update-package');
    const apply = 'def app_prefix(names):';
    assert.strictEqual(findPackageUpdateSupport(makeApp({ 'python/Lib/site-packages/pyappify/package_apply.py': apply })), 'site-packages');
    assert.strictEqual(findPackageUpdateSupport(makeApp({ 'working/pyappify/package_apply.py': apply })), 'working');
    // 1.0.24-1.0.26 apply only packages rooted at the app folder.
    const old = makeApp({ 'python/Lib/site-packages/pyappify/package_apply.py': 'def plan_changes():' });
    assert.strictEqual(findPackageUpdateSupport(old), '');
    assert.match(checkPackageUpdateSupport(old), /1.0.27/);
});
