const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
    buildRunCmd,
    buildUpdaterCmd,
    checkUpdaterSupport,
    create7zPackage,
    getPackageFormat,
    getProfilePythonPath,
    getProfileValue,
    getZipPackageFileName,
    isStoredInZip,
    removePycache,
    resolveMainScript,
    stripPython,
} = require('./package-zip');

test('stripPython removes test suites, idlelib and turtledemo but keeps what updates need', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-'));
    const lib = path.join(root, 'Lib');
    const site = path.join(lib, 'site-packages');
    const write = (rel, text = 'x') => {
        const file = path.join(root, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };
    write('Lib/test/test_os.py', '1234');
    write('Lib/test/support/__init__.py');
    write('Lib/idlelib/idle.py');
    write('Lib/turtledemo/demo.py');
    write('Lib/unittest/test/test_case.py');
    write('Lib/os.py');
    write('Lib/ensurepip/__init__.py');
    write('Lib/site-packages/numpy/_core/tests/test_numeric.py');
    write('Lib/site-packages/pandas/tests/conftest.py');
    write('Lib/site-packages/pkg/Tests/thing_test.py');
    write('Lib/site-packages/models/tests/model.bin');
    write('Lib/site-packages/pip/__init__.py');
    write('Lib/site-packages/numpy-2.0.dist-info/RECORD');
    write('include/Python.h');

    const result = stripPython(root);
    assert.strictEqual(result.dirs, 7);
    assert.ok(result.bytes >= 4);
    for (const gone of ['test', 'idlelib', 'turtledemo', 'unittest/test']) {
        assert.ok(!fs.existsSync(path.join(lib, gone)), gone);
    }
    for (const gone of ['numpy/_core/tests', 'pandas/tests', 'pkg/Tests']) {
        assert.ok(!fs.existsSync(path.join(site, gone)), gone);
    }
    // A tests folder without test modules may be data the app loads.
    assert.ok(fs.existsSync(path.join(site, 'models', 'tests', 'model.bin')));
    for (const kept of ['Lib/os.py', 'Lib/ensurepip/__init__.py', 'Lib/site-packages/pip/__init__.py',
        'Lib/site-packages/numpy-2.0.dist-info/RECORD', 'include/Python.h']) {
        assert.ok(fs.existsSync(path.join(root, kept)), kept);
    }
    assert.deepStrictEqual(stripPython(path.join(root, 'missing')), { dirs: 0, bytes: 0 });
    fs.rmSync(root, { recursive: true, force: true });
});

test('zip package name includes profile, optional version and format', () => {
    assert.strictEqual(getZipPackageFileName('app', 'win32', 'release'), 'app-win32-release.zip');
    assert.strictEqual(getZipPackageFileName('app', 'win32', 'release', 'v1.2.0'), 'app-win32-release-1.2.0.zip');
    assert.strictEqual(getZipPackageFileName('app', 'win32', 'release', 'v1.2.0', '7z'), 'app-win32-release-1.2.0.7z');
});

test('zip stores model weights and archives as is', () => {
    assert.ok(isStoredInZip('checkpoints/gpt.pth'));
    assert.ok(isStoredInZip('w2v/MODEL.SAFETENSORS'));
    assert.ok(!isStoredInZip('app/main.py'));
    assert.ok(!isStoredInZip('python/torch_cuda.dll'));
});

test('package format defaults to 7z and rejects unknown values', () => {
    assert.strictEqual(getPackageFormat(''), '7z');
    assert.strictEqual(getPackageFormat(' ZIP '), 'zip');
    assert.throws(() => getPackageFormat('rar'));
});

test('removePycache removes nested __pycache__ only', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
    fs.mkdirSync(path.join(root, 'a', '__pycache__'), { recursive: true });
    fs.mkdirSync(path.join(root, 'a', 'b', '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a', '__pycache__', 'x.cpython-312.pyc'), '');
    fs.writeFileSync(path.join(root, 'a', 'x.py'), '');
    fs.writeFileSync(path.join(root, 'a', 'sourceless.pyc'), '');
    assert.strictEqual(removePycache(root), 2);
    assert.ok(!fs.existsSync(path.join(root, 'a', '__pycache__')));
    assert.ok(!fs.existsSync(path.join(root, 'a', 'b', '__pycache__')));
    assert.ok(fs.existsSync(path.join(root, 'a', 'x.py')));
    assert.ok(fs.existsSync(path.join(root, 'a', 'sourceless.pyc')));
    fs.rmSync(root, { recursive: true, force: true });
});

const sevenZip = ['C:\\Program Files\\7-Zip\\7z.exe'].find(p => fs.existsSync(p));
test('7z package keeps app name as root and excludes the exe', { skip: !sevenZip && '7-Zip not installed' }, async () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'p7-'));
    fs.mkdirSync(path.join(dist, 'app', 'data', 'apps', 'app', 'working'), { recursive: true });
    fs.writeFileSync(path.join(dist, 'app', 'data', 'apps', 'app', 'working', 'main.py'), 'print(1)');
    fs.writeFileSync(path.join(dist, 'app', 'app.exe'), 'exe');
    const out = path.join(dist, 'app-win32-release.7z');
    // The real @actions/exec, which splits an unquoted tool path at spaces.
    const exec = (cmd, args, opts) => require('@actions/exec').exec(cmd, args, { ...opts, silent: true });
    const cmdFiles = [
        { name: 'app.cmd', content: '@echo off\r\n' },
        { name: 'app-updater.cmd', content: '@echo off\r\n' },
    ];
    await create7zPackage(exec, sevenZip, dist, 'app', cmdFiles, out);
    const listing = execFileSync(sevenZip, ['l', '-slt', out]).toString();
    const names = [...listing.matchAll(/^Path = (.+)$/gm)].map(m => m[1].trim()).slice(1).sort();
    assert.deepStrictEqual(names, [
        'app', 'app\\app-updater.cmd', 'app\\app.cmd', 'app\\data', 'app\\data\\apps', 'app\\data\\apps\\app',
        'app\\data\\apps\\app\\working', 'app\\data\\apps\\app\\working\\main.py',
    ].filter(n => n !== 'app').sort());
    assert.ok(!fs.existsSync(path.join(dist, 'app', 'app.cmd')), 'temporary cmd is removed');
    assert.ok(!fs.existsSync(path.join(dist, 'app', 'app-updater.cmd')), 'temporary updater cmd is removed');
    fs.rmSync(dist, { recursive: true, force: true });
});

test('profile values fall back to the first profile', () => {
    const profiles = [{ name: 'a', main_script: 'main.py' }, { name: 'b' }];
    assert.strictEqual(getProfileValue(profiles, profiles[1], 'main_script'), 'main.py');
});

test('PYTHONPATH is read from the upper-case key and inherited', () => {
    const profiles = [{ name: 'a', PYTHONPATH: 'src' }, { name: 'b' }, { name: 'c', PYTHONPATH: 'lib' }];
    assert.strictEqual(getProfilePythonPath(profiles, profiles[0]), 'src');
    assert.strictEqual(getProfilePythonPath(profiles, profiles[1]), 'src');
    assert.strictEqual(getProfilePythonPath(profiles, profiles[2]), 'lib');
    assert.strictEqual(getProfilePythonPath([{ name: 'a', python_path: 'src' }], { name: 'a', python_path: 'src' }), '');
});

test('resolves scripts in working dir before python Scripts', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pz-'));
    const base = path.join(root, 'apps', 'app');
    fs.mkdirSync(path.join(base, 'working'), { recursive: true });
    fs.mkdirSync(path.join(base, 'python', 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(base, 'working', 'main.py'), '');
    fs.writeFileSync(path.join(base, 'python', 'Scripts', 'tool.exe'), '');
    assert.strictEqual(resolveMainScript(root, 'app', 'main.py'), 'data\\apps\\app\\working\\main.py');
    assert.strictEqual(resolveMainScript(root, 'app', 'tool'), 'data\\apps\\app\\python\\Scripts\\tool.exe');
    assert.throws(() => resolveMainScript(root, 'app', 'missing.py'));
    fs.rmSync(root, { recursive: true, force: true });
});

test('run cmd uses bundled python for .py scripts', () => {
    const cmd = buildRunCmd({
        appName: 'app',
        profileName: 'release',
        scriptRelPath: 'data\\apps\\app\\working\\main.py',
        pythonPath: '',
        appVersion: 'v1.0.0',
    });
    assert.match(cmd, /cd \/d "%~dp0data\\apps\\app\\working"/);
    assert.match(cmd, /"%~dp0data\\apps\\app\\python\\python\.exe" "%~dp0data\\apps\\app\\working\\main\.py" %\*/);
    assert.match(cmd, /set "PYAPPIFY_APP_VERSION=v1\.0\.0"/);
    assert.ok(!cmd.includes('PYTHONPATH=') || cmd.includes('set "PYTHONPATH="'));
    assert.ok(!cmd.includes('fltmc'));
    assert.ok(!cmd.includes('start ""'));
});

test('run cmd self-elevates for admin and detaches with pythonw', () => {
    const cmd = buildRunCmd({
        appName: 'app',
        profileName: 'release',
        scriptRelPath: 'data\\apps\\app\\working\\main.py',
        admin: true,
        usePythonw: true,
    });
    assert.ok(cmd.indexOf('fltmc') < cmd.indexOf('cd /d'));
    assert.match(cmd, /-Verb RunAs -WindowStyle Hidden/);
    assert.match(cmd, /start "" "%~dp0data\\apps\\app\\python\\pythonw\.exe" "%~dp0data\\apps\\app\\working\\main\.py" %\*/);
});

test('updater cmd opens the pyappify update window for the profile', () => {
    const cmd = buildUpdaterCmd({ appName: 'app', profileName: 'release', runCmdName: 'app.cmd' });
    assert.match(cmd, /set "PYAPPIFY_APP_PROFILE=release"/);
    assert.match(cmd, /set "PYAPPIFY_RUN_CMD=app\.cmd"/);
    assert.match(cmd, /set "PYAPPIFY_APP_VERSION="/);
    assert.match(cmd, /cd \/d "%~dp0data\\apps\\app"\r\n/);
    const launch = cmd.split('\r\n').find(line => line.startsWith('start '));
    assert.match(launch, /^start "" "%~dp0data\\apps\\app\\python\\pythonw\.exe" -c "/);
    const script = launch.slice(launch.indexOf('-c "') + 4, -1);
    assert.match(script, /updater_ui\.main\(\['--session',p\]\)/);
    assert.doesNotMatch(script, /["%^&|<>]/, 'script must survive cmd.exe quoting');
});

test('updater needs pyappify with the updater window, dulwich and the repo', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-'));
    const base = path.join(root, 'apps', 'app');
    const site = path.join(base, 'python', 'Lib', 'site-packages');
    fs.mkdirSync(path.join(site, 'pyappify'), { recursive: true });
    assert.match(checkUpdaterSupport(root, 'app'), /pyappify/);
    fs.writeFileSync(path.join(site, 'pyappify', 'updater_ui.py'), '');
    assert.match(checkUpdaterSupport(root, 'app'), /Dulwich/);
    fs.mkdirSync(path.join(site, 'dulwich'));
    assert.match(checkUpdaterSupport(root, 'app'), /repository/);
    fs.mkdirSync(path.join(base, 'repo'));
    assert.strictEqual(checkUpdaterSupport(root, 'app'), '');
    fs.rmSync(root, { recursive: true, force: true });
});

test('buildPackageUpdaterCmd runs the package updater and restarts through the run cmd', () => {
    const { buildPackageUpdaterCmd } = require('./package-zip');
    const cmd = buildPackageUpdaterCmd({ appName: 'my-app', profileName: 'release', runCmdName: 'my-app.cmd' });
    assert.ok(cmd.includes('cd /d "%~dp0data\\apps\\my-app"\r\n'));
    assert.ok(cmd.includes('"%~dp0data\\apps\\my-app\\python\\python.exe" -m pyappify.package_update --run-cmd "%~dp0my-app.cmd" %*\r\n'));
    assert.ok(cmd.includes('set "PYAPPIFY_APP_PROFILE=release"'));
    assert.ok(cmd.endsWith('exit /b %ERRORLEVEL%\r\n'));
    assert.ok(!cmd.includes('PYTHONPATH=%'));
    const inlined = buildPackageUpdaterCmd({ appName: 'my-app', profileName: 'release', runCmdName: 'my-app.cmd', inlinedPyappify: true });
    assert.ok(inlined.includes('set "PYTHONPATH=%~dp0data\\apps\\my-app\\working"\r\n'));
});

test('app folder cmds run and update the app from the unpacked full update package', () => {
    const { buildPackageUpdaterCmd, buildRunCmd } = require('./package-zip');
    const run = buildRunCmd({ appName: 'my-app', profileName: 'release', scriptRelPath: 'working\\main.py',
        usePythonw: true, appFolder: true });
    assert.ok(run.includes('cd /d "%~dp0.\\working"\r\n'));
    assert.ok(run.includes('start "" "%~dp0.\\python\\pythonw.exe" "%~dp0working\\main.py" %*\r\n'));
    // No launcher app.json in the full package: pyappify must not look for one.
    assert.ok(run.includes('set "PYAPPIFY_APP_JSON_PATH="\r\n'));
    assert.ok(!run.includes('data\\apps'));
    const updater = buildPackageUpdaterCmd({ appName: 'my-app', profileName: 'release', runCmdName: 'my-app.cmd',
        inlinedPyappify: true, appFolder: true });
    assert.ok(updater.includes('set "PYTHONPATH=%~dp0.\\working"\r\n'));
    assert.ok(updater.includes('"%~dp0.\\python\\python.exe" -m pyappify.package_update --run-cmd "%~dp0my-app.cmd" %*\r\n'));
    assert.ok(!updater.includes('data\\apps'));
});
