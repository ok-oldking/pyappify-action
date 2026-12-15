const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const yaml = require('js-yaml');

const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
const defaults = Object.fromEntries(Object.entries(
    yaml.load(fs.readFileSync(path.join(__dirname, 'action.yml'), 'utf8')).inputs,
).map(([name, input]) => [name, String(input.default ?? '')]));

async function runAction(inputs = {}, cached = true, { updaterReady = false, legacyClient = false, portable = false, gitUrl = 'https://example.com/demo.git' } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pyappify-action-'));
    const previousDirectory = process.cwd();
    const buildDir = path.join(root, 'runner', 'p');
    const executable = path.join(buildDir, 'src-tauri', 'target', 'release', 'demo.exe');
    const commands = [];
    const failures = [];
    const warnings = [];
    const outputs = {};
    const write = (file, text = 'fixture') => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };
    const appJsons = [];
    const bundles = [];
    const exec = async (command, args, options = {}) => {
        commands.push([command, ...args]);
        if (command === 'git' && args.includes('ls-files')) {
            options.listeners.stdout(Buffer.from('pyappify.yml\0'));
        } else if (command === 'git' && args[0] === 'clone') {
            fs.mkdirSync(path.join(buildDir, 'src-tauri', 'assets'), { recursive: true });
            write(path.join(buildDir, 'src-tauri', 'tauri.conf.json'), '{}');
            write(path.join(buildDir, 'src-tauri', 'Cargo.toml'), 'name = "pyappify"');
            write(path.join(buildDir, 'package.json'), '{}');
        } else if (args[0] === 'tauri' && args[1] === 'build') {
            write(executable);
        } else if (args[0] === 'tauri' && args[1] === 'bundle') {
            write(path.join(buildDir, 'src-tauri', 'target', 'release', 'bundle', 'nsis', 'setup.exe'));
        } else if (command.endsWith('demo.exe') || command.endsWith('pyappify-builder.exe')) {
            const app = path.join('pyappify_dist', 'demo', 'data', 'apps', 'demo');
            write(path.join(app, 'working', 'main.py'));
            const setupConfig = path.join('pyappify_dist', 'demo', 'pyappify.yml');
            const gitUrl = fs.existsSync(setupConfig) ? yaml.load(fs.readFileSync(setupConfig, 'utf8')).profiles[0].git_url : '';
            write(path.join(app, 'app.json'), JSON.stringify({
                installed: true, current_version: 'v2.0.0-beta.1', profiles: [{ name: 'China', git_url: gitUrl }],
            }));
            write(path.join(app, 'repo', 'HEAD'));
            if (portable) {
                for (const file of ['Lib/site-packages/pip/__init__.py', 'Lib/site-packages/pip-25.0.dist-info/METADATA',
                    'Lib/ensurepip/_bundled/pip.whl', 'Scripts/pip3.12.exe', 'Lib/site-packages/dulwich/__init__.py',
                    'Lib/site-packages/dulwich-1.2.dist-info/METADATA', 'Scripts/dulwich.exe', 'Lib/pipes.py']) {
                    write(path.join(app, 'python', file));
                }
                const client = path.join(app, 'working', 'pyappify');
                write(path.join(client, 'package_apply.py'), 'PACKAGE_LAYOUT = 2');
                write(path.join(client, 'package_update.py'), legacyClient ? '' : 'PORTABLE_LAUNCHER_API = 1');
            }
            if (updaterReady) {
                const site = path.join(app, 'python', 'Lib', 'site-packages');
                write(path.join(site, 'pyappify', 'updater_ui.py'));
                write(path.join(site, 'dulwich', '__init__.py'));
            }
        }
        const tauriAppJson = path.join(buildDir, 'src-tauri', 'data', 'apps', 'demo', 'app.json');
        if (args[0] === 'tauri' && args[1] === 'bundle' && fs.existsSync(tauriAppJson)) {
            appJsons.push(JSON.parse(fs.readFileSync(tauriAppJson, 'utf8')));
            const app = path.dirname(tauriAppJson);
            const files = fs.readdirSync(app, { recursive: true }).map(file => file.replaceAll('\\', '/'));
            const config = args.includes('--config') ? JSON.parse(fs.readFileSync(args.at(-1))) : null;
            if (config) {
                for (const resource of config.bundle.resources) assert.ok(fs.existsSync(path.join(buildDir, 'src-tauri', resource)));
            }
            bundles.push({ config, files });
        }
        return 0;
    };
    const values = { ...defaults, version: 'v1.2.6', package_zip_format: 'zip', ...inputs };
    const mocks = {
        '@actions/core': {
            getInput: name => values[name] || '',
            getBooleanInput: name => String(values[name]) === 'true',
            info() {}, startGroup() {}, endGroup() {},
            warning: message => warnings.push(message),
            setFailed: message => failures.push(message),
            setOutput: (name, value) => { outputs[name] = value; },
        },
        '@actions/exec': { exec },
        '@actions/io': {
            which: async () => 'available',
            rmRF: async target => {
                assert.ok(path.resolve(target).startsWith(root + path.sep));
                fs.rmSync(target, { recursive: true, force: true });
            },
            mkdirP: async target => fs.mkdirSync(target, { recursive: true }),
            mv: async (from, to) => {
                fs.mkdirSync(path.dirname(to), { recursive: true });
                fs.renameSync(from, to);
            },
        },
    };
    try {
        process.chdir(root);
        write('pyappify.yml', yaml.dump({
            name: 'demo',
            profiles: [{ name: 'China', main_script: 'main.py', ...(gitUrl && { git_url: gitUrl }) }, { name: 'Global' }],
        }));
        if (cached) write(executable, 'signed binary');
        if (portable) write(path.join(buildDir, 'src-tauri', 'pyappify-capabilities.json'), JSON.stringify({ profileBuilder: 1, portableLauncher: 1 }));
        await vm.runInNewContext(source, {
            require: name => mocks[name] || require(name),
            process: { platform: 'win32', env: {
                RUNNER_TEMP: path.join(root, 'runner'),
                GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2.0.0-beta.1',
            } },
        });
        const files = fs.existsSync('pyappify_dist') ? fs.readdirSync('pyappify_dist') : [];
        // Zip entry names are stored uncompressed, so a byte search finds them.
        const archives = Object.fromEntries(files.filter(file => file.endsWith('.zip'))
            .map(file => [file, fs.readFileSync(path.join('pyappify_dist', file)).toString('latin1')]));
        return { commands, failures, warnings, outputs, files, archives, appJsons, bundles };
    } finally {
        process.chdir(previousDirectory);
        assert.ok(root.startsWith(path.join(os.tmpdir(), 'pyappify-action-')));
        fs.rmSync(root, { recursive: true, force: true });
    }
}

test('setup defaults to true and creates online and both profile installers', async () => {
    const result = await runAction();
    assert.deepEqual(result.failures, []);
    assert.equal(result.commands.filter(command => command[2] === 'bundle').length, 3);
    assert.ok(result.files.includes('demo-win32-online-setup.exe'));
    assert.ok(result.files.includes('demo-win32-China-setup.exe'));
    assert.ok(result.files.includes('demo-win32-Global-setup.exe'));
});

test('HTTP setup and update ZIP share a pip-free payload, without changing the original installer', async () => {
    const r = await runAction({ package_update: true, add_version_name: true }, true,
        { portable: true, gitUrl: 'https://github.com/example/demo.git' });
    assert.deepEqual(r.failures, []);
    assert.equal(r.bundles.length, 4);
    for (const [i, name] of ['China', 'Global'].entries()) {
        const [http, git] = r.bundles.slice(i * 2);
        const base = `demo-win32-${name}-setup-2.0.0-beta.1`;
        assert.ok(r.files.includes(base + '.exe'));
        assert.ok(r.files.includes(base + '-http-update.exe'));
        assert.equal(http.config.productName, 'demo-http-update');
        assert.equal(http.config.mainBinaryName, 'demo');
        assert.deepEqual(http.config.bundle.resources, ['data', 'demo.cmd', 'demo-updater.cmd']);
        const zip = r.archives[`demo-win32-${name}-full-v2.0.0-beta.1.zip`];
        for (const file of ['pyappify-package.json', 'pyappify-launcher.exe', 'python/Lib/pipes.py']) {
            assert.ok(http.files.includes(file));
            assert.ok(zip.includes(file));
        }
        assert.ok(http.files.includes('pyappify-http-setup.json'));
        assert.ok(!zip.includes('pyappify-http-setup.json'));
        assert.ok(!git.files.some(file => file.startsWith('pyappify-')));
        assert.equal(git.config, null);
        for (const file of ['repo/HEAD', 'python/Lib/site-packages/pip', 'python/Lib/site-packages/pip-25.0.dist-info',
            'python/Lib/ensurepip', 'python/Scripts/pip3.12.exe', 'python/Lib/site-packages/dulwich',
            'python/Lib/site-packages/dulwich-1.2.dist-info', 'python/Scripts/dulwich.exe']) {
            assert.ok(git.files.includes(file), file);
            assert.ok(!http.files.includes(file), file);
            assert.ok(!zip.includes(file), file);
        }
    }
    const legacy = await runAction({ package_update: true }, true,
        { portable: true, legacyClient: true, gitUrl: 'https://github.com/example/demo.git' });
    assert.deepEqual(legacy.failures, []);
    assert.equal(legacy.bundles.length, 2);
    assert.ok(!legacy.files.some(name => name.endsWith('-http-update.exe')));
});

test('portable-capable builds ship the launcher and CMDs, keeping setup independent', async () => {
    const result = await runAction({ version: 'v2.0.0-beta.1', package_zip: true, package_update: true },
        true, { portable: true, gitUrl: 'https://github.com/example/demo.git' });
    assert.deepEqual(result.failures, []);
    assert.equal(result.commands.filter(([cmd]) => cmd.endsWith('pyappify-builder.exe')).length, 2);
    assert.equal(Object.keys(result.archives).length, 4);
    for (const zip of Object.values(result.archives)) {
        assert.ok(zip.includes('demo/demo.exe'));
        assert.ok(zip.includes('demo/demo.cmd'));
        assert.ok(zip.includes('demo/data/apps/demo/pyappify-launcher.exe'));
        assert.ok(!zip.includes('pyappify-builder.exe'));
    }
    const plain = await runAction({ package_zip: true }, true, { portable: true });
    assert.deepEqual(plain.failures, []);
    assert.ok(plain.archives['demo-win32-Global.zip'].includes('demo/data/apps/demo/pyappify-portable.json'));
    const legacy = await runAction({ package_zip: true });
    assert.ok(!legacy.archives['demo-win32-Global.zip'].includes('demo/demo.exe'));
});

test('archive-only builds prepare every profile without bundling installers', async () => {
    const result = await runAction({ build_setup: false, package_zip: true }, false);
    assert.deepEqual(result.failures, []);
    assert.ok(result.commands.some(command => command.join(' ') === 'pnpm tauri build --no-bundle'));
    assert.equal(result.commands.filter(command => command[2] === 'bundle').length, 0);
    assert.ok(result.files.includes('demo-win32-China.zip'));
    assert.ok(result.files.includes('demo-win32-Global.zip'));
    assert.ok(!result.files.some(file => file.endsWith('.exe')));
});

test('setup and archives can both be enabled', async () => {
    const result = await runAction({ package_zip: true });
    assert.deepEqual(result.failures, []);
    assert.ok(result.files.includes('demo-win32-China.zip'));
    assert.ok(result.files.includes('demo-win32-China-setup.exe'));
});

test('rejects disabling both outputs before running any build commands', async () => {
    const result = await runAction({ build_setup: false, package_zip: false });
    assert.deepEqual(result.failures, ['At least one of build_setup, package_zip or package_update must be true.']);
    assert.equal(result.commands.length, 0);
});

test('binary-only signing mode allows both outputs disabled, including a cached binary', async () => {
    for (const cached of [true, false]) {
        const result = await runAction({ build_exe_only: true, build_setup: false }, cached);
        assert.deepEqual(result.failures, []);
        assert.ok(result.outputs['exe-path'].endsWith('demo.exe'));
        assert.equal(result.commands.filter(command => command[2] === 'bundle').length, 0);
        assert.ok(result.files.every(file => file === 'demo'));
    }
});

test('archives get an updater cmd when the bundled python can run the update window', async () => {
    const result = await runAction({ build_setup: false, package_zip: true }, true, { updaterReady: true });
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.warnings, []);
    const archive = result.archives['demo-win32-Global.zip'];
    assert.ok(archive.includes('demo/demo.cmd'));
    assert.ok(archive.includes('demo/demo-updater.cmd'));
});

test('archives skip the updater cmd with a warning when pyappify is missing or it is disabled', async () => {
    const missing = await runAction({ build_setup: false, package_zip: true });
    assert.deepEqual(missing.failures, []);
    assert.equal(missing.warnings.length, 2);
    assert.match(missing.warnings[0], /demo-updater\.cmd.*pyappify/);
    assert.ok(!missing.archives['demo-win32-China.zip'].includes('demo-updater.cmd'));

    const disabled = await runAction({ build_setup: false, package_zip: true, package_zip_updater: false });
    assert.deepEqual(disabled.warnings, []);
    assert.ok(disabled.archives['demo-win32-China.zip'].includes('demo/demo.cmd'));
    assert.ok(!disabled.archives['demo-win32-China.zip'].includes('demo-updater.cmd'));
});

test('writes release notes once from the bundled repo, outside the dist folder', async () => {
    const result = await runAction({ package_zip: true }, true, { updaterReady: true });
    assert.deepEqual(result.failures, []);
    assert.equal(result.outputs['release-notes-path'], 'pyappify_release_notes.md');
    assert.equal(result.outputs['release-notes'], '');
    assert.ok(!result.files.includes('pyappify_release_notes.md'));
    const shows = result.commands.filter(command => command[0] === 'git' && command.includes('show'));
    assert.equal(shows.length, 1);
    assert.equal(shows[0].at(-1), 'v2.0.0-beta.1:CHANGELOG.md');
});

test('packages local files without a git_url: no online setup, no repo or updater in archives', async () => {
    const result = await runAction({ package_zip: true, app_version: 'v2.0.0-beta.1' }, true, { updaterReady: true, gitUrl: '' });
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.warnings, []);
    const commandLines = result.commands.map(command => command.join(' '));
    assert.ok(commandLines.some(line => line.startsWith('git init -q --bare')));
    assert.ok(commandLines.some(line => line.endsWith('tag v2.0.0-beta.1')));
    assert.equal(commandLines.filter(line => line.endsWith('remote remove origin')).length, 2);
    assert.ok(!result.files.includes('demo-win32-online-setup.exe'));
    assert.ok(result.files.includes('demo-win32-China-setup.exe'));
    assert.ok(result.files.includes('demo-win32-Global-setup.exe'));
    const archive = result.archives['demo-win32-China.zip'];
    assert.ok(archive.includes('demo/demo.cmd'));
    assert.ok(!archive.includes('demo-updater.cmd'));
    assert.ok(!archive.includes('apps/demo/repo/'));
    // Setups keep the snapshot repo the launcher needs, and app.json no runner path.
    assert.equal(result.appJsons.length, 2);
    assert.deepEqual(result.appJsons[0].profiles, [{ name: 'China', git_url: '' }]);
});

test('use_git_url false packages local files even when pyappify.yml has a git_url', async () => {
    const result = await runAction({ use_git_url: false, build_setup: false, package_zip: true });
    assert.deepEqual(result.failures, []);
    assert.ok(result.commands.some(command => command.includes('init') && command.includes('--bare')));
    assert.ok(!result.archives['demo-win32-China.zip'].includes('apps/demo/repo/'));
});

test('git_url builds clone as before without a local snapshot', async () => {
    const result = await runAction({ package_zip: true });
    assert.deepEqual(result.failures, []);
    assert.ok(!result.commands.some(command => command.includes('--bare')));
    assert.ok(result.files.includes('demo-win32-online-setup.exe'));
});

test('archives keep the git repo only for their updater', async () => {
    const withUpdater = await runAction({ build_setup: false, package_zip: true }, true, { updaterReady: true });
    assert.deepEqual(withUpdater.failures, []);
    assert.ok(withUpdater.archives['demo-win32-China.zip'].includes('demo/demo-updater.cmd'));
    assert.ok(withUpdater.archives['demo-win32-China.zip'].includes('apps/demo/repo/'));

    const withoutUpdater = await runAction({ build_setup: false, package_zip: true, package_zip_updater: false });
    assert.deepEqual(withoutUpdater.failures, []);
    assert.ok(withoutUpdater.archives['demo-win32-China.zip'].includes('apps/demo/working/'));
    assert.ok(!withoutUpdater.archives['demo-win32-China.zip'].includes('apps/demo/repo/'));
});

test('package_update alone emits just the full ZIP and index per profile', async () => {
    for (const legacyClient of [true, false]) {
        const r = await runAction({ build_setup: false, package_update: true }, true,
            { portable: true, legacyClient, gitUrl: 'https://github.com/example/demo.git' });
        assert.deepEqual(r.failures, []);
        assert.equal(r.files.length, 4);
        assert.equal(r.files.filter(f => f.endsWith('-update.json')).length, 2);
        assert.equal(Object.keys(r.archives).length, 2);
        assert.equal(r.warnings.some(w => w.includes('CMD-only')), legacyClient);
        for (const zip of Object.values(r.archives)) {
            assert.ok(zip.includes('demo/demo.cmd'));
            assert.equal(zip.includes('demo/demo.exe'), !legacyClient);
            assert.equal(zip.includes('pyappify-launcher.exe'), !legacyClient);
        }
    }
});
