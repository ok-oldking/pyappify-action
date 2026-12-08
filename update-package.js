// Update packages: the app folder (data/apps/<name>) as a full zip, incremental zips from
// earlier versions and an index naming them, for updates without git and pip. The client
// is pyappify-python's package_update / package_apply.
//
// Each version has pyappify-package.json at the app folder's root: version, update
// sources and the size and sha256 of every file. An incremental zip holds the added and
// modified files, the new pyappify-package.json and a changes.json in MirrorChyan's
// incremental format (added, modified, deleted, added_dir, deleted_dir), so packages
// MirrorChyan derives from the full zips apply the same way.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { compareKeys, isReleaseKey, versionKey } = require('./versions');

const PACKAGE_FILE = 'pyappify-package.json';
const CHANGES_FILE = 'changes.json';
const FORMAT = 1;
// Never part of an update: launcher state, git data, the client's own state.
const EXCLUDED_TOP_LEVEL = new Set(['repo', 'app.json', '.update', 'update-settings.json', PACKAGE_FILE]);
const SOURCE_TYPES = ['github', 'http', 'mirrorchyan'];
// Clients read the changed files from the full package with range requests; the one
// incremental package, from the previous release, saves those requests.
const DEFAULT_DELTA_COUNT = 1;
const DEFAULT_DELTA_MAX_RATIO = 0.7;
// Model weights and archives barely compress: stored as is, they zip many times faster.
const STORED_EXTENSIONS = new Set([
    '.pth', '.pt', '.bin', '.safetensors', '.ckpt', '.onnx', '.gguf', '.npz',
    '.zip', '.7z', '.gz', '.xz', '.bz2', '.zst', '.whl',
]);

function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(1024 * 1024);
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
    const files = {};
    const walk = (dir, rel) => {
        const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            const relPath = rel ? `${rel}/${entry.name}` : entry.name;
            if (!rel && EXCLUDED_TOP_LEVEL.has(entry.name)) continue;
            if (entry.name === '__pycache__') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full, relPath);
            else if (entry.isFile()) files[relPath] = { size: fs.statSync(full).size, sha256: sha256File(full) };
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
        delta: (from, to) => `${base}-delta-${fileVersion(from)}-${fileVersion(to)}.zip`,
        meta: version => `${base}-package-${fileVersion(version)}.json`,
        metaPrefix: `${base}-package-`,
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

function parentDirs(rel) {
    const parts = rel.split('/');
    const dirs = [];
    for (let i = 1; i < parts.length; i++) dirs.push(parts.slice(0, i).join('/'));
    return dirs;
}

// MirrorChyan's changes.json between two file maps; pyappify-package.json is always modified.
function diffManifests(oldFiles, newFiles) {
    const added = [];
    const modified = [];
    const deleted = [];
    for (const [rel, info] of Object.entries(newFiles)) {
        const old = oldFiles[rel];
        if (!old) added.push(rel);
        else if (old.sha256 !== info.sha256 || old.size !== info.size) modified.push(rel);
    }
    for (const rel of Object.keys(oldFiles)) if (!newFiles[rel]) deleted.push(rel);
    const oldDirs = new Set(Object.keys(oldFiles).flatMap(parentDirs));
    const newDirs = new Set(Object.keys(newFiles).flatMap(parentDirs));
    const added_dir = [...newDirs].filter(dir => !oldDirs.has(dir)).sort();
    const deleted_dir = [...oldDirs].filter(dir => !newDirs.has(dir)).sort();
    modified.push(PACKAGE_FILE);
    return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort(), added_dir, deleted_dir };
}

function changedBytes(changes, files) {
    return [...changes.added, ...changes.modified].reduce((sum, rel) => sum + (files[rel] ? files[rel].size : 0), 0);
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

// The earlier versions incremental packages are built from: newest first, at most `count`,
// older than `version`; releases only unless `version` is a prerelease.
function selectBaseVersions(versions, version, count) {
    const target = versionKey(version);
    if (!target) return [];
    const releaseOnly = isReleaseKey(target);
    return versions
        .map(item => ({ item, key: versionKey(item) }))
        .filter(({ key }) => key && compareKeys(key, target) < 0 && (!releaseOnly || isReleaseKey(key)))
        .sort((a, b) => compareKeys(b.key, a.key))
        .slice(0, count)
        .map(({ item }) => item);
}

// { version: package meta } of earlier versions from a folder of <base>-package-<version>.json files.
function readBaseMetasFromDir(dir, names) {
    const metas = {};
    if (!dir || !fs.existsSync(dir)) return metas;
    for (const file of fs.readdirSync(dir)) {
        if (!file.startsWith(names.metaPrefix) || !file.endsWith('.json')) continue;
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
            if (meta && meta.version && meta.files) metas[meta.version] = meta;
        } catch {
            // Not a package meta.
        }
    }
    return metas;
}

async function fetchJson(fetchImpl, url, headers = {}) {
    const response = await fetchImpl(url, { headers: { 'User-Agent': 'pyappify-action', ...headers } });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.json();
}

// { version: package meta } of earlier releases of a GitHub repository, from their
// <base>-package-<version>.json assets.
async function fetchBaseMetasFromGithub(fetchImpl, repository, token, names, version, count, log) {
    const headers = { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    // Assets download from their public URL: a token must not follow the redirect to storage.
    const releases = await fetchJson(fetchImpl, `https://api.github.com/repos/${repository}/releases?per_page=100`, headers);
    const byTag = new Map();
    for (const release of releases) {
        if (release.draft || !release.tag_name) continue;
        const asset = (release.assets || []).find(item => item.name === names.meta(release.tag_name));
        if (asset) byTag.set(release.tag_name, asset);
    }
    const metas = {};
    for (const tag of selectBaseVersions([...byTag.keys()], version, count)) {
        const asset = byTag.get(tag);
        try {
            const meta = await fetchJson(fetchImpl, asset.browser_download_url);
            if (meta && meta.files) metas[tag] = meta;
        } catch (error) {
            log(`Could not download ${asset.name}: ${error.message}`);
        }
    }
    return metas;
}

// { version: package meta } of the latest version at an HTTP update folder.
async function fetchBaseMetasFromHttp(fetchImpl, baseUrl, names, log) {
    const base = baseUrl.replace(/\/+$/, '');
    try {
        const index = await fetchJson(fetchImpl, `${base}/${encodeURIComponent(names.index)}`);
        const meta = await fetchJson(fetchImpl, `${base}/${encodeURIComponent(names.meta(index.version))}`);
        return meta && meta.files ? { [index.version]: meta } : {};
    } catch (error) {
        log(`No earlier version at ${base}: ${error.message}`);
        return {};
    }
}

// Writes pyappify-package.json into appDir and the meta, full zip, incremental zips and
// index into distDir. baseMetas: { version: meta } of earlier versions. Returns the files written.
// fullExtra: { name: content } added to the full zip only, outside the file list, such as the cmds that
// run the app from the unpacked full package.
async function buildUpdatePackages(archiver, { appDir, distDir, meta, baseMetas, notes, deltaCount, deltaMaxRatio, log, fullExtra = {} }) {
    const names = packageNames(meta.app, meta.platform, meta.profile);
    const metaJson = `${JSON.stringify(meta, null, 2)}\n`;
    const prefix = `data/apps/${meta.app}/`;
    fs.writeFileSync(path.join(appDir, PACKAGE_FILE), metaJson);
    const written = [];

    const metaPath = path.join(distDir, names.meta(meta.version));
    fs.writeFileSync(metaPath, metaJson);
    written.push(metaPath);

    const fullPath = path.join(distDir, names.full(meta.version));
    await createUpdateZip(archiver, appDir, prefix, [...Object.keys(meta.files), PACKAGE_FILE], fullExtra, fullPath);
    const full = describeFile(fullPath);
    written.push(fullPath);
    log(`Full update package ${full.file}: ${(full.size / 1024 ** 2).toFixed(1)} MB.`);

    const deltas = [];
    const bases = selectBaseVersions(Object.keys(baseMetas), meta.version, deltaCount);
    for (const from of bases) {
        const changes = diffManifests(baseMetas[from].files, meta.files);
        const rels = [...changes.added, ...changes.modified];
        const bytes = changedBytes(changes, meta.files);
        const totalBytes = Object.values(meta.files).reduce((sum, info) => sum + info.size, 0);
        if (totalBytes && bytes > deltaMaxRatio * totalBytes) {
            log(`Skipping the incremental package from ${from}: it changes ${(100 * bytes / totalBytes).toFixed(0)}% of the files.`);
            continue;
        }
        const deltaPath = path.join(distDir, names.delta(from, meta.version));
        // changes.json lists paths from the zip's root, like MirrorChyan's.
        const rooted = Object.fromEntries(Object.entries(changes).map(([key, list]) => [key, list.map(rel => prefix + rel)]));
        await createUpdateZip(archiver, appDir, prefix, rels, { [CHANGES_FILE]: `${JSON.stringify(rooted, null, 2)}\n` }, deltaPath);
        const delta = { from, ...describeFile(deltaPath) };
        deltas.push(delta);
        written.push(deltaPath);
        log(`Incremental update package from ${from}: ${changes.added.length} added, ${changes.modified.length} modified, ` +
            `${changes.deleted.length} deleted, ${(delta.size / 1024 ** 2).toFixed(1)} MB.`);
    }
    if (!bases.length) log('No earlier version found: only the full update package is built.');

    const indexPath = path.join(distDir, names.index);
    const index = { format: FORMAT, app: meta.app, profile: meta.profile, platform: meta.platform, version: meta.version, notes: notes || '', full, deltas };
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
    written.push(indexPath);
    return written;
}

// Where the app imports a pyappify that applies update packages laid out as data/apps/<name>
// (1.0.27+): 'site-packages', 'working' (its source copied into the app, as ok-script's
// inline_ok_requirements does) or ''.
function findPackageUpdateSupport(appDir) {
    const supports = dir => {
        const file = path.join(dir, 'pyappify', 'package_apply.py');
        return fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('def app_prefix(');
    };
    if (supports(path.join(appDir, 'python', 'Lib', 'site-packages'))) return 'site-packages';
    if (supports(path.join(appDir, 'working'))) return 'working';
    return '';
}

// '' when the app can apply update packages, otherwise why not.
function checkPackageUpdateSupport(appDir) {
    return findPackageUpdateSupport(appDir)
        ? ''
        : 'neither the bundled Python nor the app folder has pyappify with update-package support (pyappify 1.0.27 or newer)';
}

function getDeltaCount(input) {
    if (input === undefined || input === null || input === '') return DEFAULT_DELTA_COUNT;
    const value = Number(input);
    if (!Number.isInteger(value) || value < 0) throw new Error(`update_delta_count must be a whole number >= 0, got '${input}'`);
    return value;
}

function getDeltaMaxRatio(input) {
    if (input === undefined || input === null || input === '') return DEFAULT_DELTA_MAX_RATIO;
    const value = Number(input);
    if (!(value > 0 && value <= 1)) throw new Error(`update_delta_max_ratio must be in (0, 1], got '${input}'`);
    return value;
}

module.exports = {
    CHANGES_FILE,
    PACKAGE_FILE,
    buildManifest,
    buildUpdatePackages,
    checkPackageUpdateSupport,
    findPackageUpdateSupport,
    createPackageMeta,
    diffManifests,
    fetchBaseMetasFromGithub,
    fetchBaseMetasFromHttp,
    fileVersion,
    getDeltaCount,
    getDeltaMaxRatio,
    getUpdateConfig,
    githubRepository,
    packageNames,
    readBaseMetasFromDir,
    selectBaseVersions,
};
