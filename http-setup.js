const fs = require('node:fs');
const path = require('node:path');

// Keep the original builder output intact for the Git installer. Filter before
// hashing so a later full or incremental ZIP cannot restore the update tools.
function stageHttpApp(source, target) {
    fs.cpSync(source, target, {
        recursive: true,
        filter(file) {
            const rel = path.relative(source, file).replaceAll('\\', '/');
            if (/^(repo|\.update|update-settings\.json)$/i.test(rel) || /(^|\/)\.git$/i.test(rel)) return false;
            if (/^python\/Lib\/ensurepip$/i.test(rel)) return false;
            if (/^python\/Lib\/site-packages\/(?:pip|dulwich)(?:-[\w.+-]+\.(?:dist|egg)-info)?$/i.test(rel)) return false;
            if (/^python\/Scripts\/(?:pip[\d.]*|dulwich|git)(?:-script)?(?:\.exe|\.cmd|\.bat|\.py)?$/i.test(rel)) return false;
            return true;
        },
    });
}

// NSIS uses the product name as its install directory and uninstall key.
// Keep the launcher basename unchanged: that identifies data/apps/<name>.
async function withHttpSetup(tauriDir, appName, commands, bundle) {
    const appDir = path.join(tauriDir, 'data', 'apps', appName);
    const config = {
        productName: appName + '-http-update',
        identifier: appName + '.http-update',
        mainBinaryName: appName,
        bundle: { resources: ['data', ...Object.keys(commands)] },
    };
    const created = [];
    const write = (file, data) => {
        fs.writeFileSync(file, data, { flag: 'wx' });
        created.push(file);
    };
    try {
        // Installer-only state must stay outside the update manifest and ZIP.
        write(path.join(appDir, 'pyappify-http-setup.json'), '{}\n');
        for (const [name, contents] of Object.entries(commands)) {
            write(path.join(tauriDir, name), contents);
        }
        const file = path.resolve(tauriDir, 'pyappify-http.conf.json');
        write(file, JSON.stringify(config));
        await bundle(file);
    } finally {
        for (const file of created) fs.rmSync(file, { force: true });
    }
}

module.exports = { stageHttpApp, withHttpSetup };
