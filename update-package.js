// Update packages: the app as a full zip, laid out like the portable archive, and an index
// naming it, for updates without git and pip. The client is pyappify-python's
// package_update / package_apply, which reads the changed files from the full zip with
// range requests, or applies MirrorChyan's incremental packages derived from the full zips.
//
// Each version has pyappify-package.json at the app folder's root: version, update
// sources and the size and sha256 of every file.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PACKAGE_FILE = 'pyappify-package.json';
const FORMAT = 1;
// Never part of an update: launcher state, git data, the client's own state.
const EXCLUDED_TOP_LEVEL = new Set(['repo', 'app.json', '.update', 'update-settings.json', PACKAGE_FILE]);
const SOURCE_TYPES = ['github', 'http', 'mirrorchyan'];
// Model weights and archives barely compress: stored as is, they zip many times faster.
const STORED_EXTENSIONS = new Set([
    '.pth', '.pt', '.bin', '.safetensors', '.ckpt', '.onnx', '.gguf', '.npz',
    '.zip', '.7z', '.gz', '.xz', '.bz2', '.zst', '.whl',
]);

function sha256File(filePath, buffer = Buffer.alloc(1024 * 1024)) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(filePath, 'r');
    try {
        let read;
        while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}

// { 'python/python.exe': { size, sha256 }, ... } for every file of the app folder, sorted.
function buildManifest(appDir) {
    const buffer = Buffer.alloc(1024 * 1024);
    const files = {};
    const walk = (dir, rel) => {
        const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            const relPath = rel ? `${rel}/${entry.name}` : entry.name;
            if (!rel && EXCLUDED_TOP_LEVEL.has(entry.name)) continue;
            if (entry.name === '__pycache__') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full, relPath);
            else if (entry.isFile()) files[relPath] = { size: fs.statSync(full).size, sha256: sha256File(full, buffer) };
        }
    };
    walk(appDir, '');
    return files;
}

function packageBaseName(appName, platform, profileName) {
    return `${appName}-${platform}-${profileName}`;
}

// A version as it may appear in a file name (tags such as app/v1.2 hold a slash).
function fileVersion(version) {
    return String(version).replace(/[\\/:*?"<>|\s]/g, '_');
}

function packageNames(appName, platform, profileName) {
    const base = packageBaseName(appName, platform, profileName);
    return {
        index: `${base}-update.json`,
        full: version => `${base}-full-${fileVersion(version)}.zip`,
    };
}

// owner/name of a GitHub URL, else ''.
function githubRepository(url) {
    const match = /github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(url || ''));
    return match ? `${match[1]}/${match[2]}` : '';
}

// The update block of pyappify.yml for a profile (its own update, else the top-level one),
// checked; sources default to the GitHub repository. Profiles do not inherit the first
// profile's update: each profile's packages are separate downloads.
function getUpdateConfig(config, repository, profile = {}) {
    const block = profile.update && typeof profile.update === 'object' ? profile.update : config.update;
    const update = block && typeof block === 'object' ? block : {};
    const sources = Array.isArray(update.sources) ? update.sources : [];
    const checked = sources.map((source, index) => {
        if (!source || typeof source !== 'object') throw new Error(`update.sources[${index}] must be a mapping`);
        const type = String(source.type || 'github').toLowerCase();
        if (!SOURCE_TYPES.includes(type)) {
            throw new Error(`update.sources[${index}].type must be one of ${SOURCE_TYPES.join(', ')}, got '${source.type}'`);
        }
        if (type === 'http' && !source.url) throw new Error(`update.sources[${index}] (http) needs url`);
        if (type === 'mirrorchyan' && !source.rid) throw new Error(`update.sources[${index}] (mirrorchyan) needs rid`);
        if (type === 'github' && !source.repo && !repository) {
            throw new Error(`update.sources[${index}] (github) needs repo: no GitHub repository was detected`);
        }
        return { ...source, type };
    });
    if (!checked.length) {
        if (!repository) throw new Error("package_update needs update.sources in pyappify.yml: no GitHub repository was detected");
        checked.push({ type: 'github' });
    }
    return { sources: checked };
}

function createPackageMeta({ appName, profileName, platform, version, repository, update, files, python }) {
    return {
        format: FORMAT,
        app: appName,
        profile: profileName,
        platform,
        version,
        repository: repository || '',
        index_name: packageNames(appName, platform, profileName).index,
        python: python || '',
        update,
        files,
    };
}

// Zips the files `rels` of appDir plus `extra` ({ name: string content }) with paths relative to appDir.
// App files go under prefix (data/apps/<name>/), as in the archive; extra names are from the zip's root.
function createUpdateZip(archiver, appDir, prefix, rels, extra, zipPath) {
    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(zipPath);
        const archive = archiver('zip', { zlib: { level: 9 } });
        output.on('close', resolve);
        output.on('error', reject);
        archive.on('error', reject);
        archive.pipe(output);
        for (const rel of rels) {
            const store = STORED_EXTENSIONS.has(path.extname(rel).toLowerCase());
            archive.file(path.join(appDir, ...rel.split('/')), { name: prefix + rel, store });
        }
        for (const [name, content] of Object.entries(extra)) archive.append(content, { name });
        archive.finalize();
    });
}

function describeFile(filePath) {
    return { file: path.basename(filePath), size: fs.statSync(filePath).size, sha256: sha256File(filePath) };
}

// Writes pyappify-package.json into appDir and the full zip and index into distDir. Returns the
// files written. fullExtra: { name from the zip's root: content } added outside the file list,
// such as the cmds that run the app from the unpacked full package.
async function buildUpdatePackages(archiver, { appDir, distDir, meta, notes, log, fullExtra = {} }) {
    const names = packageNames(meta.app, meta.platform, meta.profile);
    const metaJson = `${JSON.stringify(meta, null, 2)}\n`;
    // In one top folder named after the app, like the portable archive.
    const top = `${meta.app}/`;
    const prefix = `${top}data/apps/${meta.app}/`;
    fs.writeFileSync(path.join(appDir, PACKAGE_FILE), metaJson);
    const written = [];

    const fullPath = path.join(distDir, names.full(meta.version));
    const extra = Object.fromEntries(Object.entries(fullExtra).map(([name, content]) => [top + name, content]));
    await createUpdateZip(archiver, appDir, prefix, [...Object.keys(meta.files), PACKAGE_FILE], extra, fullPath);
    const full = describeFile(fullPath);
    written.push(fullPath);
    log(`Full update package ${full.file}: ${(full.size / 1024 ** 2).toFixed(1)} MB.`);

    const indexPath = path.join(distDir, names.index);
    const index = { format: FORMAT, app: meta.app, profile: meta.profile, platform: meta.platform, version: meta.version, notes: notes || '', full };
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
    written.push(indexPath);
    return written;
}

// Where the app imports a pyappify that applies update packages in a top folder
// (<name>/data/apps/<name>, PACKAGE_LAYOUT 2, 1.0.28+): 'site-packages', 'working' (its source
// copied into the app, as ok-script's inline_ok_requirements does) or ''.
function clientLocation(appDir) {
    // main.py imports working/pyappify before site-packages when both exist.
    for (const [source, parent] of [
        ['working', path.join(appDir, 'working')],
        ['site-packages', path.join(appDir, 'python', 'Lib', 'site-packages')],
    ]) {
        const dir = path.join(parent, 'pyappify');
        if (fs.existsSync(path.join(dir, '__init__.py')) || fs.existsSync(path.join(dir, 'package_apply.py'))) {
            return { source, dir };
        }
    }
    return null;
}

function findPackageUpdateSupport(appDir) {
    const client = clientLocation(appDir);
    if (!client) return '';
    const file = path.join(client.dir, 'package_apply.py');
    const match = fs.existsSync(file) && /^PACKAGE_LAYOUT = (\d+)/m.exec(fs.readFileSync(file, 'utf8'));
    return match && Number(match[1]) >= 2 ? client.source : '';
}

function supportsPortableLauncher(appDir, packageUpdate) {
    const client = clientLocation(appDir);
    if (!client) return !packageUpdate;
    const file = path.join(client.dir, 'package_update.py');
    if (!fs.existsSync(file)) return false;
    const code = fs.readFileSync(file, 'utf8');
    const api = /^PORTABLE_LAUNCHER_API = (\d+)/m.exec(code);
    // 1.0.29b1 predates the explicit capability.
    return api ? Number(api[1]) >= 1 : /^def install_portable_launcher\(/m.test(code);
}

// '' when the app can apply update packages, otherwise why not.
function checkPackageUpdateSupport(appDir) {
    return findPackageUpdateSupport(appDir)
        ? ''
        : 'neither the bundled Python nor the app folder has pyappify with update-package support (pyappify 1.0.28 or newer)';
}

module.exports = {
    supportsPortableLauncher,
    PACKAGE_FILE,
    buildManifest,
    buildUpdatePackages,
    checkPackageUpdateSupport,
    findPackageUpdateSupport,
    createPackageMeta,
    fileVersion,
    getUpdateConfig,
    githubRepository,
    packageNames,
};
