// index.js
const core = require('@actions/core');
const exec = require('@actions/exec');
const tc = require('@actions/tool-cache');
const io = require('@actions/io');
const yaml = require('js-yaml');
const fs = require('fs');
const path = require('path');
const archiver = require('archiver');
const { stageHttpApp, withHttpSetup } = require('./http-setup');
const { NSIS_DICT_SIZE_MB, getInstallerFileName, getMainBinaryName, prepareNsisTemplate, prepareTauriConfig, presetNsisBundleType } = require('./build-config');
const { getSetupVersion, setupProfile, withPersistentCache } = require('./setup-profile');
const { getKeepReleases, trimRepo } = require('./trim-repo');
const { getExtraFiles, placeExtraFiles } = require('./extra-files');
const { normalizeLaunchers } = require('./launchers');
const { buildLocalSetupConfig, createSourceSnapshot, hasGitSource, stripGitSource, usesLocalSource } = require('./local-source');
const { RECENT_COMMITS, SHORT_HASH_LENGTH, buildReleaseNotes, recentCommitNotes } = require('./release-notes');
const { changelogVersion, isVersionTag, sortVersionTags } = require('./versions');
const {
    buildManifest,
    buildUpdatePackages,
    checkPackageUpdateSupport,
    createPackageMeta,
    findPackageUpdateSupport,
    supportsPortableLauncher,
    getUpdateConfig,
    githubRepository,
} = require('./update-package');
const {
    buildPackageUpdaterCmd,
    buildRunCmd,
    buildUpdaterCmd,
    checkUpdaterSupport,
    create7zPackage,
    createZipPackage,
    getPackageFormat,
    getProfilePythonPath,
    getProfileValue,
    getUpdaterCmdName,
    getZipPackageFileName,
    readPreparedAppVersion,
    removePycache,
    resolveMainScript,
    stripPython,
} = require('./package-zip');

async function find7z() {
    const onPath = await io.which('7z', false);
    if (onPath) return onPath;
    const fallback = path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe');
    if (fs.existsSync(fallback)) return fallback;
    throw new Error("package_zip_format is '7z' but 7z was not found on PATH or in Program Files.");
}

async function setupPnpm() {
    core.startGroup('Setting up pnpm');
    let pnpmPath = await io.which('pnpm');
    if (pnpmPath) {
        core.info(`pnpm is already installed at: ${pnpmPath}. Skipping setup.`);
        core.endGroup();
        return;
    }
    await exec.exec('npm', ['install', '-g', 'pnpm']);
    core.info('pnpm has been installed.');
    core.endGroup();
}

async function setupRust() {
    core.startGroup('Setting up Rust');
    if (await io.which('cargo', false)) {
        core.info('Rust (cargo) is already installed. Skipping setup.');
        core.endGroup();
        return;
    }
    if (process.platform === 'win32') {
        core.info('Downloading rustup-init.exe for Windows');
        const rustupInitPath = await tc.downloadTool('https://win.rustup.rs/x86_64');
        const newPath = path.join(path.dirname(rustupInitPath), 'rustup-init.exe');
        await io.mv(rustupInitPath, newPath);
        await exec.exec(newPath, ['-y', '--no-modify-path', '--default-toolchain', 'stable']);
    } else {
        core.info('Downloading rustup.sh for Linux/macOS');
        const rustupInit = await tc.downloadTool('https://sh.rustup.rs');
        await exec.exec('sh', [rustupInit, '-y', '--no-modify-path', '--default-toolchain', 'stable']);
    }
    core.addPath(path.join(process.env.HOME || process.env.USERPROFILE, '.cargo', 'bin'));
    if (process.platform === 'darwin') {
        core.info('Installing macOS cross-compilation targets');
        await exec.exec('rustup', ['target', 'add', 'aarch64-apple-darwin']);
        await exec.exec('rustup', ['target', 'add', 'x86_64-apple-darwin']);
    }
    if (process.platform === 'linux') {
        core.info('Installing Linux dependencies');
        await exec.exec('sudo', ['apt-get', 'update']);
        await exec.exec('sudo', ['apt-get', 'install', '-y', 'libwebkit2gtk-4.0-dev', 'libwebkit2gtk-4.1-dev', 'libappindicator3-dev', 'librsvg2-dev', 'patchelf']);
    }
    core.info('Rust is set up.');
    core.endGroup();
}

async function removeIfExists(directoryPath) {
    if (fs.existsSync(directoryPath)) {
        await io.rmRF(directoryPath);
        core.info(`Removed dir if exists: ${directoryPath}`);
    }
}

// Sets the LZMA dictionary size in the launcher's NSIS template before bundling. Runs on
// every build, so a launcher reused from an earlier build gets it too.
function prepareNsisCompression(buildDir) {
    const srcTauri = path.join(buildDir, 'src-tauri');
    const tauriConfPath = path.join(srcTauri, 'tauri.conf.json');
    if (!fs.existsSync(tauriConfPath)) return;
    const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
    const nsis = (tauriConf.bundle && tauriConf.bundle.windows && tauriConf.bundle.windows.nsis) || {};
    if (!nsis.template) {
        core.info("The launcher uses Tauri's built-in NSIS template; keeping its default LZMA dictionary.");
        return;
    }
    const templatePath = path.join(srcTauri, nsis.template);
    const template = fs.readFileSync(templatePath, 'utf8');
    const prepared = prepareNsisTemplate(template);
    if (prepared === null) {
        core.warning(`No SetCompressor line in ${templatePath}; installers keep NSIS's default 8 MB LZMA dictionary.`);
        return;
    }
    if (prepared !== template) fs.writeFileSync(templatePath, prepared);
    core.info(`NSIS installers use a ${NSIS_DICT_SIZE_MB} MB LZMA dictionary.`);
}

function allowPnpmBuildScripts(packageJsonPath) {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const pnpmConfig = packageJson.pnpm || {};
    const onlyBuiltDependencies = new Set(pnpmConfig.onlyBuiltDependencies || []);
    onlyBuiltDependencies.add('esbuild');

    packageJson.pnpm = {
        ...pnpmConfig,
        onlyBuiltDependencies: Array.from(onlyBuiltDependencies).sort(),
    };

    fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
    core.info(`Allowed pnpm build scripts for: ${packageJson.pnpm.onlyBuiltDependencies.join(', ')}`);
}

async function gitOutput(args) {
    let stdout = '';
    const code = await exec.exec('git', args, {
        ignoreReturnCode: true,
        silent: true,
        listeners: { stdout: (data) => (stdout += data.toString()) },
    });
    return code === 0 ? stdout : '';
}

// The version for add_version_name: the workflow tag, else the newest version tag
// reachable from the checkout, else the checkout's short commit hash.
async function getAppVersion() {
    if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME) {
        return process.env.GITHUB_REF_NAME;
    }
    const tags = (await gitOutput(['tag', '--merged', 'HEAD'])).split(/\r?\n/).map(tag => tag.trim()).filter(Boolean);
    const [latestTag] = sortVersionTags(tags);
    if (latestTag) return latestTag;
    const commit = (await gitOutput(['rev-parse', `--short=${SHORT_HASH_LENGTH}`, 'HEAD'])).trim();
    if (commit) {
        core.warning(`add_version_name: no version tag found, naming files after commit ${commit}.`);
        return commit;
    }
    core.warning('add_version_name: no version tag or git commit found, leaving the version out of file names.');
    return '';
}

// After a setup from the local snapshot: drop the snapshot's origin and the
// profiles' git_url in app.json, both runner paths. Without them the launcher
// uses the bundled repository and never fetches.
async function detachLocalSource(dataDir, appName, repoPath) {
    if (fs.existsSync(repoPath)) {
        await exec.exec('git', ['-C', repoPath, 'remote', 'remove', 'origin'], { ignoreReturnCode: true, silent: true });
    }
    const appJsonPath = path.join(dataDir, 'apps', appName, 'app.json');
    if (!fs.existsSync(appJsonPath)) return;
    const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
    if (!Array.isArray(appJson.profiles)) return;
    appJson.profiles = appJson.profiles.map(profile => ({ ...profile, git_url: '' }));
    fs.writeFileSync(appJsonPath, JSON.stringify(appJson, null, 2));
}

// owner/name of the app's GitHub repository: the workflow's, else a profile's git_url,
// else the checkout's origin.
async function getRepository(config) {
    if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
    for (const profile of config.profiles || []) {
        const repository = githubRepository(profile.git_url);
        if (repository) return repository;
    }
    return githubRepository((await gitOutput(['remote', 'get-url', 'origin'])).trim());
}

async function run() {
    try {
        const buildExeOnly = core.getBooleanInput('build_exe_only');
        const buildSetup = core.getBooleanInput('build_setup');
        const addVersionName = core.getBooleanInput('add_version_name');
        const packageZip = core.getBooleanInput('package_zip');
        const packageFormat = getPackageFormat(core.getInput('package_zip_format'));
        const packageZipUpdater = core.getBooleanInput('package_zip_updater');
        const useGitUrl = core.getBooleanInput('use_git_url');
        const stripPythonInput = core.getBooleanInput('strip_python');
        const packageUpdate = core.getBooleanInput('package_update');
        if (!buildExeOnly && !buildSetup && !packageZip && !packageUpdate) {
            throw new Error('At least one of build_setup, package_zip or package_update must be true.');
        }
        const sevenZip = !buildExeOnly && packageZip && packageFormat === '7z' ? await find7z() : null;
        const setupVersion = getSetupVersion(core.getInput('app_version'));
        const buildDir = process.env.RUNNER_TEMP
            ? path.join(process.env.RUNNER_TEMP, 'p')
            : 'p';
        core.info(`start running buildExeOnly:${buildExeOnly}`);
        core.info(`Using build directory: ${buildDir}`);

        const distDir = 'pyappify_dist';
        await removeIfExists(distDir);

        const configFile = 'pyappify.yml';
        if (!fs.existsSync(configFile)) throw new Error(`${configFile} not found.`);
        const config = yaml.load(fs.readFileSync(configFile, 'utf8'));
        const appName = config.name;
        if (!appName || !config.profiles) throw new Error(`'name' or 'profiles' not found in ${configFile}.`);
        const localSource = usesLocalSource(config, useGitUrl);
        const keepReleases = localSource ? null : getKeepReleases(config);
        const repository = packageUpdate ? await getRepository(config) : '';
        // Checked up front, so a bad update block fails before the long build.
        if (packageUpdate) for (const profile of config.profiles) getUpdateConfig(config, repository, profile);

        const appDistDir = path.join(distDir, appName);
        fs.mkdirSync(appDistDir, { recursive: true });

        const platform = process.platform;
        const exeSuffix = platform === 'win32' ? '.exe' : '';
        const appBinaryName = `${appName}${exeSuffix}`;
        const mainBinaryName = getMainBinaryName(appName);
        const mainBinaryFileName = `${mainBinaryName}${exeSuffix}`;
        const exeDestPath = path.join(appDistDir, appBinaryName);
        const exeSourcePath = path.join(buildDir, 'src-tauri', 'target', 'release', mainBinaryFileName);

        let pyappifyVersion = core.getInput('version');


        if (!fs.existsSync(exeSourcePath)) {
            core.startGroup('Cloning pyappify repository');
            await exec.exec('git', ['clone', 'https://github.com/ok-oldking/pyappify.git', buildDir]);
            if (pyappifyVersion) {
                core.info(`Checking out specified version: ${pyappifyVersion}`);
                await exec.exec('git', ['checkout', `tags/${pyappifyVersion}`], { cwd: buildDir });
            } else {
                core.info('Checking out the latest tag.');
                let latestTag = '';
                await exec.exec('git', ['describe', '--tags', '--abbrev=0', '--exclude=*-*'], {
                    cwd: buildDir,
                    listeners: { stdout: (data) => (latestTag += data.toString()) },
                });
                latestTag = latestTag.trim();
                if (!latestTag) throw new Error('Could not determine the latest tag.');
                core.info(`Latest tag found: ${latestTag}`);
                pyappifyVersion = latestTag
                await exec.exec('git', ['checkout', latestTag], { cwd: buildDir });
            }
            core.endGroup();

            await setupPnpm();
            await setupRust();

            core.startGroup('Reading and preparing build');
            const embeddedConfigPath = path.join(buildDir, 'src-tauri', 'assets', configFile);
            if (localSource) fs.writeFileSync(embeddedConfigPath, yaml.dump(stripGitSource(config)));
            else fs.copyFileSync(configFile, embeddedConfigPath);
            if (fs.existsSync('icons')) {
                const targetPath = path.join(buildDir, 'src-tauri', 'icons')
                core.info(`icons folder exists copy to ${targetPath}`);
                fs.cpSync('icons', targetPath, { recursive: true });
            } else {
                core.info(`icons does not exist.`);
            }

            const tauriConfPath = path.join(buildDir, 'src-tauri', 'tauri.conf.json');
            const tauriConf = fs.readFileSync(tauriConfPath, 'utf8');
            const newTauriConf = prepareTauriConfig(tauriConf, appName, pyappifyVersion);
            fs.writeFileSync(tauriConfPath, newTauriConf);

            const cargoTomlPath = path.join(buildDir, 'src-tauri', 'Cargo.toml');
            const cargoToml = fs.readFileSync(cargoTomlPath, 'utf8');
            const newCargoToml = cargoToml.replace(/name = "pyappify"/g, `name = "${appName}"`);
            fs.writeFileSync(cargoTomlPath, newCargoToml);

            allowPnpmBuildScripts(path.join(buildDir, 'package.json'));

            if (config.uac === true) {
                const buildRsPath = path.join(buildDir, 'src-tauri', 'build.rs');
                const buildRs = fs.readFileSync(buildRsPath, 'utf8');
                const newBuildRs = buildRs.replace('const UAC: bool = false;', 'const UAC: bool = true;');
                fs.writeFileSync(buildRsPath, newBuildRs);
                core.info('UAC set to true in build.rs');
            }
            core.endGroup();
            core.startGroup('Building application with Cargo');
            await exec.exec('pnpm', ['install'], { cwd: buildDir });
            await exec.exec('pnpm', ['tauri', 'build', '--no-bundle'], { cwd: buildDir });
            if (fs.existsSync(exeSourcePath) && presetNsisBundleType(exeSourcePath)) {
                core.info('Set the bundle type to NSIS in the exe, so bundling leaves a signed exe unchanged.');
            }
            core.endGroup();
        }

        if (buildExeOnly) {
            if (!fs.existsSync(exeSourcePath)) {
                throw new Error(`Binary not found at ${exeSourcePath} after build attempt.`);
            }
            core.setOutput('exe-path', exeSourcePath);
            core.setOutput('exe-folder', path.dirname(exeSourcePath));
            core.info(`build_exe_only is true. Action finished. Exe path: ${exeSourcePath}`);
            return;
        }

        core.startGroup('Packaging application profiles');

        if (!fs.existsSync(exeSourcePath)) throw new Error(`Binary not found at ${exeSourcePath}`);
        fs.copyFileSync(exeSourcePath, exeDestPath);

        if (platform !== 'win32') fs.chmodSync(exeDestPath, '755');

        // The second invocation of a signing build reuses the checkout and EXE.
        // Keep 1.x builds on their original setup and archive paths.
        const capsPath = path.join(buildDir, 'src-tauri', 'pyappify-capabilities.json');
        const caps = fs.existsSync(capsPath) ? JSON.parse(fs.readFileSync(capsPath, 'utf8')) : {};
        const beta1 = pyappifyVersion === 'v2.0.0-beta.1';
        const useBuilder = platform === 'win32' && (caps.profileBuilder === 1 || beta1);
        const canLaunch = platform === 'win32' && (caps.portableLauncher === 1 || beta1);
        const builder = path.join(buildDir, 'src-tauri', 'target', 'release', 'pyappify-builder.exe');
        if (useBuilder && !fs.existsSync(builder)) {
            await exec.exec('cargo', ['build', '--release', '-p', 'pyappify-builder'], { cwd: path.join(buildDir, 'src-tauri') });
        }

        // File names carry the version without the tag's name prefix and v (release-v1.2.0 -> 1.2.0).
        const appVersion = addVersionName ? changelogVersion(setupVersion || await getAppVersion()) : '';
        if (appVersion) core.info(`Adding version ${appVersion} to installer names`);

        core.info(`read profiles ${config.profiles}`);

        const tauriDataPath = path.join(buildDir, 'src-tauri', 'data');
        let releaseNotes = null;
        // Outside the app folder: a local run has no RUNNER_TEMP and builds in ./p.
        const workDir = process.env.RUNNER_TEMP || require('os').tmpdir();
        const snapshotDir = path.join(workDir, `pyappify_source_${appName}`);
        if (localSource) {
            core.startGroup('Snapshotting the local app files');
            const count = await createSourceSnapshot(exec.exec, {
                sourceDir: '.', snapshotDir, appName, version: setupVersion,
                excludeDirs: [buildDir],
                // The packaged pyappify.yml must not point the launcher back at git_url.
                replacements: hasGitSource(config) ? { [configFile]: yaml.dump(stripGitSource(config)) } : {},
            });
            core.info(`Packaging ${count} local files instead of cloning a git repository` +
                (setupVersion ? ` (version ${setupVersion}).` : '.'));
            core.endGroup();
        }
        if (buildSetup) prepareNsisCompression(buildDir);
        if (buildSetup && localSource) {
            core.info('Skipping the online installer: without a git repository it has nothing to download.');
        } else if (buildSetup) {
            core.startGroup('Creating online installer');
            await removeIfExists(tauriDataPath);
            await io.mkdirP(tauriDataPath);
            await exec.exec('pnpm', ['tauri', 'bundle'], { cwd: buildDir });
            const nsisDirOnline = path.join(buildDir, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
            const onlineInstallerFile = fs.readdirSync(nsisDirOnline).find(f => f.endsWith('.exe'));
            if (!onlineInstallerFile) {
                throw new Error(`Could not find the generated NSIS installer for the online setup in ${nsisDirOnline}`);
            }
            const onlineInstallerName = getInstallerFileName(`${appName}-${platform}-online-setup`, appVersion);
            const onlineInstallerDest = path.join(distDir, onlineInstallerName);
            await io.mv(path.join(nsisDirOnline, onlineInstallerFile), onlineInstallerDest);
            core.info(`Created and moved online installer to ${onlineInstallerDest}`);
            core.endGroup();
        }

        for (const profile of config.profiles) {
            core.info(`Processing profile: ${profile.name}`);

            // The launcher reads a pyappify.yml next to its exe before its embedded one.
            const setupConfigPath = path.join(appDistDir, configFile);
            if (localSource) fs.writeFileSync(setupConfigPath, yaml.dump(buildLocalSetupConfig(config, snapshotDir)));
            else if (useBuilder) fs.copyFileSync(configFile, setupConfigPath);
            try {
                // pip's downloads stay in the build folder, which local runs reuse.
                await withPersistentCache(path.join(buildDir, 'cache'), appDistDir, () =>
                    setupProfile(exec.exec, useBuilder ? builder : exeDestPath, profile.name, appName, appDistDir, setupVersion));
            } finally {
                fs.rmSync(setupConfigPath, { force: true });
            }

            await removeIfExists(tauriDataPath);

            const generatedDataPath = path.join(appDistDir, 'data');
            if (fs.existsSync(generatedDataPath)) {
                const removed = removePycache(generatedDataPath);
                core.info(`Removed ${removed} __pycache__ folders from ${generatedDataPath}`);
            }
            const bundledPythonPath = path.join(generatedDataPath, 'apps', appName, 'python');
            if (stripPythonInput && fs.existsSync(bundledPythonPath)) {
                const stripped = stripPython(bundledPythonPath);
                core.info(`Stripped ${stripped.dirs} test and unused stdlib folders from ${bundledPythonPath}: ` +
                    `${(stripped.bytes / 1024 ** 2).toFixed(1)} MB.`);
            }
            if (fs.existsSync(bundledPythonPath)) {
                const launchers = normalizeLaunchers(bundledPythonPath);
                if (launchers) core.info(`Normalized ${launchers} Python script entry points.`);
            }
            const bundledRepoPath = path.join(generatedDataPath, 'apps', appName, 'repo');
            if (localSource) await detachLocalSource(generatedDataPath, appName, bundledRepoPath);
            const extraFiles = getExtraFiles(config.profiles, profile);
            if (extraFiles.length) {
                const workingPath = path.join(generatedDataPath, 'apps', appName, 'working');
                const placed = placeExtraFiles('.', workingPath, extraFiles);
                core.info(`Added extra_files ${extraFiles.join(', ')} to ${workingPath}: ` +
                    `${placed.files} files, ${(placed.bytes / 1024 ** 3).toFixed(2)} GB.`);
            }
            // Read before trimming, which drops the older tags the notes look back to.
            const preparedVersion = readPreparedAppVersion(generatedDataPath, appName);
            if (!releaseNotes && fs.existsSync(bundledRepoPath)) {
                if (isVersionTag(preparedVersion)) {
                    releaseNotes = await buildReleaseNotes(exec.exec, bundledRepoPath, preparedVersion);
                    core.info(`Release notes for ${preparedVersion} from ${releaseNotes.source}` +
                        (releaseNotes.previous ? ` since ${releaseNotes.previous}` : ''));
                } else {
                    releaseNotes = await recentCommitNotes(exec.exec, bundledRepoPath);
                    core.info(`No version tag prepared; release notes list the ${RECENT_COMMITS} most recent commits.`);
                }
            }
            if (keepReleases && fs.existsSync(bundledRepoPath)) {
                await trimRepo(exec.exec, bundledRepoPath, keepReleases, message => core.info(message));
            }
            const appDataPath = path.join(generatedDataPath, 'apps', appName);
            const requested = canLaunch && (packageZip || packageUpdate);
            const portable = requested && supportsPortableLauncher(appDataPath, packageUpdate);
            if (requested && !portable) {
                core.warning('This Python client cannot distinguish a portable EXE from an installed launcher. ' +
                    'Keeping CMD-only archives. Pin pyappify[standalone]==1.0.29b2 to enable the portable EXE.');
            }
            const http = packageUpdate && portable && !!findPackageUpdateSupport(appDataPath);
            const gitData = http ? path.join(distDir, '.git-setup-data') : generatedDataPath;
            if (http) {
                await io.mv(generatedDataPath, gitData);
                stageHttpApp(path.join(gitData, 'apps', appName), appDataPath);
            }
            const commands = {};
            const portableLauncher = path.join(appDataPath, 'pyappify-launcher.exe');
            const portableMarker = path.join(appDataPath, 'pyappify-portable.json');
            if (portable && packageUpdate) {
                // Older updaters only write under data/apps/<name>. Include a
                // verified copy so a CMD-only install can acquire the root EXE.
                fs.copyFileSync(exeDestPath, portableLauncher);
            } else if (portable && packageZip) {
                fs.writeFileSync(portableMarker, '{}\n');
            }
            let withPackageUpdater = false;
            let inlinedPyappify = false;
            if (packageUpdate && fs.existsSync(appDataPath)) {
                core.startGroup(`Building update packages for profile ${profile.name}`);
                const version = preparedVersion || setupVersion || await getAppVersion();
                if (!version) throw new Error('package_update needs an app version: push a version tag or set app_version.');
                const meta = createPackageMeta({
                    appName, profileName: profile.name, platform, version, repository,
                    update: getUpdateConfig(config, repository, profile), files: buildManifest(appDataPath),
                });
                const issue = checkPackageUpdateSupport(appDataPath);
                if (issue) core.warning(`Update packages were built, but the app cannot apply them: ${issue}.`);
                withPackageUpdater = !issue;
                inlinedPyappify = findPackageUpdateSupport(appDataPath) === 'working';
                // MirrorChyan and other download pages hand out the full package as the app: it is
                // laid out like the archive, with its cmds and app.json, which updates leave alone.
                const fullExtra = {};
                if (portable) fullExtra[appBinaryName] = fs.readFileSync(exeDestPath);
                const appJsonPath = path.join(appDataPath, 'app.json');
                if (fs.existsSync(appJsonPath)) fullExtra[`data/apps/${appName}/app.json`] = fs.readFileSync(appJsonPath);
                const mainScript = getProfileValue(config.profiles, profile, 'main_script');
                if (mainScript) {
                    const runCmdName = `${appName}.cmd`;
                    commands[runCmdName] = buildRunCmd({
                        appName,
                        profileName: profile.name,
                        scriptRelPath: resolveMainScript(generatedDataPath, appName, mainScript),
                        pythonPath: getProfilePythonPath(config.profiles, profile),
                        admin: getProfileValue(config.profiles, profile, 'admin') === true,
                        usePythonw: getProfileValue(config.profiles, profile, 'use_pythonw') === true,
                    });
                    if (withPackageUpdater) {
                        commands[getUpdaterCmdName(appName)] = buildPackageUpdaterCmd({
                            appName, profileName: profile.name, runCmdName, inlinedPyappify,
                        });
                    }
                }
                await buildUpdatePackages(archiver, {
                    appDir: appDataPath, distDir, meta,
                    notes: releaseNotes ? releaseNotes.notes : '',
                    log: message => core.info(message), fullExtra: { ...fullExtra, ...commands },
                });
                core.endGroup();
            }
            if (packageZip) {
                if (!fs.existsSync(generatedDataPath)) {
                    throw new Error(`package_zip is enabled but no data was generated at ${generatedDataPath}`);
                }
                const mainScript = getProfileValue(config.profiles, profile, 'main_script');
                if (!mainScript) throw new Error(`main_script not set for profile ${profile.name}`);
                const runCmdName = `${appName}.cmd`;
                const gitUpdater = packageZipUpdater && !localSource && !packageUpdate;
                const updaterIssue = gitUpdater ? checkUpdaterSupport(generatedDataPath, appName) : '';
                const withUpdater = gitUpdater && !updaterIssue;
                if (updaterIssue) core.warning(`Skipping ${getUpdaterCmdName(appName)}: ${updaterIssue}.`);
                const cmdFiles = [{
                    name: runCmdName,
                    content: buildRunCmd({
                        appName,
                        profileName: profile.name,
                        scriptRelPath: resolveMainScript(generatedDataPath, appName, mainScript),
                        pythonPath: getProfilePythonPath(config.profiles, profile),
                        // With an updater the version changes after packaging, so pyappify reads it
                        // from the repo or pyappify-package.json.
                        appVersion: withUpdater || packageUpdate ? '' : readPreparedAppVersion(generatedDataPath, appName),
                        admin: getProfileValue(config.profiles, profile, 'admin') === true,
                        usePythonw: getProfileValue(config.profiles, profile, 'use_pythonw') === true,
                    }),
                }];
                if (withPackageUpdater && packageZipUpdater) {
                    cmdFiles.push({
                        name: getUpdaterCmdName(appName),
                        content: buildPackageUpdaterCmd({ appName, profileName: profile.name, runCmdName, inlinedPyappify }),
                    });
                }
                if (portable) cmdFiles.push({ name: appBinaryName, content: fs.readFileSync(exeDestPath) });
                if (withUpdater) {
                    cmdFiles.push({
                        name: getUpdaterCmdName(appName),
                        content: buildUpdaterCmd({ appName, profileName: profile.name, runCmdName }),
                    });
                }
                const packagePath = path.join(distDir, getZipPackageFileName(appName, platform, profile.name, appVersion, packageFormat));
                // Archives run the app from working, a checkout that does not need repo (git data
                // only). Only the updater reads repo, so archives without it leave repo out.
                // Next to the app folder, so the move is a rename on the same drive (a temp dir on
                // another drive fails with EXDEV), yet outside what the archive packs.
                const stashedRepoPath = path.join(distDir, `.repo_stash_${appName}`);
                const stashRepo = !http && !withUpdater && fs.existsSync(bundledRepoPath);
                if (stashRepo) {
                    await removeIfExists(stashedRepoPath);
                    await io.mv(bundledRepoPath, stashedRepoPath);
                    core.info('Leaving the app repository out of the archive: it has no updater to use it.');
                }
                try {
                    if (packageFormat === '7z') {
                        await create7zPackage(exec.exec, sevenZip, distDir, appName, cmdFiles, packagePath);
                    } else {
                        await createZipPackage(archiver, generatedDataPath, cmdFiles, packagePath, appName);
                    }
                } finally {
                    if (stashRepo) await io.mv(stashedRepoPath, bundledRepoPath);
                }
                core.info(`Created ${packageFormat} package ${packagePath}`);
            }
            if (buildSetup) {
                const installerName = getInstallerFileName(`${appName}-${platform}-${profile.name}-setup`, appVersion);
                const bundleProfile = async (name, config) => {
                    await exec.exec('pnpm', ['tauri', 'bundle', ...(config ? ['--config', config] : [])], { cwd: buildDir });
                    const nsisDir = path.join(buildDir, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
                    const file = fs.readdirSync(nsisDir).find(f => f.endsWith('.exe'));
                    if (!file) throw new Error(`Could not find the generated NSIS installer in ${nsisDir}`);
                    await io.mv(path.join(nsisDir, file), path.join(distDir, name));
                    core.info(`Created installer ${name}`);
                };
                if (http) {
                    if (!commands[`${appName}.cmd`]) throw new Error(`main_script not set for profile ${profile.name}`);
                    await io.mv(generatedDataPath, tauriDataPath);
                    await withHttpSetup(path.join(buildDir, 'src-tauri'), appName, commands,
                        config => bundleProfile(installerName.replace(/\.exe$/, '-http-update.exe'), config));
                    await removeIfExists(tauriDataPath);
                }
                // Setup installs update through the launcher with git and pip. pyappify-package.json would
                // make the app also offer package updates, which the launcher's versions do not follow.
                fs.rmSync(path.join(appDataPath, 'pyappify-package.json'), { force: true });
                if (portable && packageUpdate) fs.rmSync(portableLauncher, { force: true });
                if (portable && packageZip && !packageUpdate) fs.rmSync(portableMarker, { force: true });
                if (fs.existsSync(gitData)) {
                    await io.mv(gitData, tauriDataPath);
                    core.info(`Moved data for profile ${profile.name} to ${tauriDataPath}`);
                }

                await bundleProfile(installerName);
            } else if (http) {
                await removeIfExists(gitData);
            }

            for (const file of fs.readdirSync(appDistDir)) {
                if (file !== appBinaryName) {
                    fs.rmSync(path.join(appDistDir, file), { recursive: true, force: true });
                }
            }
            core.info(`Done packaging profile ${profile.name}`);
        }

        await removeIfExists(appDistDir);
        if (localSource) await removeIfExists(snapshotDir);
        core.info(`deleting ${appDistDir}`);
        core.endGroup();

        // Outside distDir, so a release step uploading pyappify_dist/* does not attach it.
        const releaseNotesPath = 'pyappify_release_notes.md';
        fs.writeFileSync(releaseNotesPath, releaseNotes ? releaseNotes.notes : '');
        core.setOutput('release-notes', releaseNotes ? releaseNotes.notes : '');
        core.setOutput('release-notes-path', releaseNotesPath);

        const releaseFiles = fs.readdirSync(distDir).map(f => path.join(distDir, f));
        const assets = releaseFiles.join('\n')
        core.setOutput('pyappify-assets', releaseFiles.join('\n'));
        core.setOutput('dist-path', distDir);
        core.info(`pyappify-assets ${assets}`);
        core.info(`dist-path ${assets}`);
    } catch (error) {
        core.setFailed(error.message);
    }
}

run();
