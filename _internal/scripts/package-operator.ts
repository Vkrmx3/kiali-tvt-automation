import { execFile } from 'node:child_process';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import { safePathSegment } from '../src/naming.js';
import { isSupportedNodeVersion } from '../src/operator.js';
import { projectDirectories } from '../src/paths.js';

interface LockedPackage {
  version?: string;
  dev?: boolean;
  optional?: boolean;
  link?: boolean;
}

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

const launcher = [
  '@echo off',
  'setlocal',
  'cd /d "%~dp0_internal"',
  'if errorlevel 1 (',
  '  echo The TVT folder is incomplete. Extract the whole package, including _internal.',
  '  pause',
  '  exit /b 1',
  ')',
  'set "TVT_NODE=%~dp0_internal\\runtime\\node.exe"',
  'if not exist "%TVT_NODE%" (',
  '  echo The TVT portable runtime is missing. Ask the maintainer to restore the complete package.',
  '  pause',
  '  exit /b 1',
  ')',
  'if not exist "%~dp0_internal\\app\\operator.js" (',
  '  echo TVT application files are missing. Ask the maintainer to restore the complete folder.',
  '  pause',
  '  exit /b 1',
  ')',
  'set "PLAYWRIGHT_BROWSERS_PATH=%~dp0_internal\\browsers"',
  '"%TVT_NODE%" "%~dp0_internal\\app\\operator.js" --data-directory "%~dp0."',
  'set "TVT_EXIT=%ERRORLEVEL%"',
  'echo.',
  'pause',
  'exit /b %TVT_EXIT%',
  '',
].join('\r\n');

const guide = [
  'KIALI TVT - START HERE',
  '',
  'Extract the whole ZIP into an approved, writable local folder before starting.',
  'Do not run the tool from inside the ZIP.',
  '',
  '1. Open services.xlsx. On Run Settings, choose the environment and enter the release name.',
  '2. On Services, enter Namespace, Service Name, and Expected Version for every service.',
  '3. Save the workbook, then double-click Run-TVT.cmd.',
  '4. Check the target and confirm. Complete SSO/MFA in the browser only when requested.',
  '5. Review the report that opens in Excel. Saved reports are in the output folder.',
  '',
  'All populated service rows run, including hidden or filtered rows.',
  'The tool uses saved values only. It never guesses the intended release version.',
  'Press Enter without a confirmation to cancel. Do not enter credentials in the launcher.',
  '',
  'The _internal folder contains application files. Do not edit, remove, or move it separately.',
  'Copy the whole TVT folder when moving the tool, including _internal.',
  'Saved login sessions remain private to your Windows account and are not included here.',
  '',
  '64-bit Windows is required. Node.js and Playwright Chromium are included.',
  'No Node.js installation, npm commands, or first-run downloads are needed.',
  'Corporate network/VPN access and your own Kiali account are still required.',
  'If the maintainer configured Edge-based SSO, approved Microsoft Edge must also be installed.',
  'Desktop Excel is used to open completed reports. If it cannot open, the report remains saved.',
  'Contact the maintainer for setup, missing-file, environment, or permission errors.',
  '',
].join('\r\n');

async function exists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function chromiumDirectories(root: string): Promise<string[]> {
  const cli = path.join(root, 'node_modules', 'playwright', 'cli.js');
  if (!await exists(cli)) throw new Error('Playwright is missing. Run npm.cmd ci in _internal before packaging.');
  // Ask the installed Playwright version for its exact browser revisions and Windows helper tools.
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'install', '--dry-run', 'chromium'], {
    cwd: root, env: { ...process.env, FORCE_COLOR: '0' }, windowsHide: true, timeout: 30000,
  });
  const remaining = new Set(['chromium', 'chromium_headless_shell', 'ffmpeg', 'winldd']);
  const directories: string[] = [];
  for (const match of stdout.matchAll(/^\s*Install location:\s*(.+?)\s*$/gm)) {
    const directory = match[1];
    const name = directory && path.isAbsolute(directory) ? /^(chromium|chromium_headless_shell|ffmpeg|winldd)-\d+$/.exec(path.basename(directory))?.[1] : undefined;
    if (!directory || !name || !remaining.delete(name)) throw new Error('Unrecognized Playwright Chromium install plan. No portable package can be produced from it.');
    directories.push(directory);
  }
  if (remaining.size) throw new Error('Incomplete Playwright Chromium install plan. Check the installed Playwright version before packaging.');
  for (const directory of directories) {
    if (!await exists(directory) || !await exists(path.join(directory, 'INSTALLATION_COMPLETE'))) {
      throw new Error(`Missing or incomplete browser component ${path.basename(directory)}. Run npx.cmd playwright install chromium in _internal, then package again.`);
    }
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Browser components must be ordinary directories, not links: ${directory}.`);
  }
  return directories;
}

async function copyPortableAssets(internal: string, browsers: string[]): Promise<void> {
  const license = path.join(path.dirname(process.execPath), 'LICENSE');
  if (!await exists(license) || !(await lstat(license)).isFile()) {
    throw new Error('The maintainer Node distribution is missing its LICENSE file. Use an approved official Windows Node distribution to build the portable package.');
  }
  const runtime = path.join(internal, 'runtime');
  await mkdir(runtime);
  await copyFile(process.execPath, path.join(runtime, 'node.exe'));
  await copyFile(license, path.join(runtime, 'LICENSE'));
  for (const source of browsers) {
    const relative = path.relative(source, internal);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
      throw new Error('Choose an output directory outside the installed browser directories.');
    }
    await cp(source, path.join(internal, 'browsers', path.basename(source)), {
      recursive: true,
      filter: async (candidate) => {
        if ((await lstat(candidate)).isSymbolicLink()) throw new Error(`Linked browser files cannot be packaged: ${candidate}.`);
        return true;
      },
    });
  }
}

function compileApplication(root: string, output: string): void {
  const configPath = path.join(root, 'tsconfig.json');
  const loaded = ts.readConfigFile(configPath, ts.sys.readFile);
  const sourceDirectory = path.join(root, 'src');
  const parsed = ts.parseJsonConfigFileContent(loaded.config, ts.sys, root, {
    noEmit: false, noEmitOnError: true, declaration: false, declarationMap: false,
    emitDeclarationOnly: false, sourceMap: false, inlineSourceMap: false,
    incremental: false, composite: false, rootDir: sourceDirectory, outDir: output,
  }, configPath);
  const sources = parsed.fileNames.filter((file) => !path.relative(sourceDirectory, file).startsWith('..') && !path.isAbsolute(path.relative(sourceDirectory, file)));
  if (!sources.length) throw new Error('No application source files were found.');
  const program = ts.createProgram(sources, parsed.options);
  const diagnostics = [...(loaded.error ? [loaded.error] : []), ...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
  if (diagnostics.length) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: (file) => file, getCurrentDirectory: () => root, getNewLine: () => '\n',
    }));
  }
  const result = program.emit();
  if (result.emitSkipped || result.diagnostics.length) throw new Error('Application compilation did not complete.');
}

export async function packageOperator(sourceDirectory = projectRoot, outputDirectory?: string): Promise<{ directory: string; runtimePackages: number; browserComponents: number }> {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build the portable operator package on 64-bit Windows using an x64 Node.js runtime.');
  if (!isSupportedNodeVersion(process.versions.node)) throw new Error('Build the portable package with approved Node.js 22.13 or newer in the Node 22 or 24 release lines.');
  const { applicationDirectory: root, operatorDirectory } = projectDirectories(sourceDirectory);
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; engines?: Record<string, string>; dependencies?: Record<string, string> };
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) throw new Error('The application package.json must specify a release version.');
  const destination = path.resolve(outputDirectory ?? path.join(root, 'dist', `TVT-${safePathSegment(manifest.version)}-win-x64`));
  if (await exists(destination)) throw new Error('The operator folder already exists. Choose a new destination; existing input and reports will not be overwritten.');
  await mkdir(path.dirname(destination), { recursive: true });
  const staged = await mkdtemp(path.join(path.dirname(destination), '.tvt-package-'));
  let runtimePackages = 0;
  try {
    const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8')) as { lockfileVersion: number; packages?: Record<string, LockedPackage> };
    if (lock.lockfileVersion < 2 || !lock.packages) throw new Error('A current npm package-lock.json is required to select the runtime dependencies.');
    const browsers = await chromiumDirectories(root);
    const internal = path.join(staged, '_internal');
    await mkdir(path.join(internal, 'node_modules'), { recursive: true });
    for (const [location, metadata] of Object.entries(lock.packages)) {
      if (!location.startsWith('node_modules/') || metadata.dev) continue;
      if (location.split('/').some((part) => part === '..' || part === '.') || path.isAbsolute(location) || metadata.link) {
        throw new Error('Linked or unsafe dependency locations are not supported in operator packages.');
      }
      const source = path.join(root, location);
      if (!await exists(source)) {
        if (metadata.optional) continue;
        throw new Error(`Missing runtime dependency: ${location}. Complete the maintainer dependency installation first.`);
      }
      if ((await lstat(source)).isSymbolicLink()) throw new Error(`Linked runtime dependency cannot be packaged: ${location}.`);
      const installed = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8')) as { version: string };
      if (installed.version !== metadata.version) throw new Error(`Installed dependency does not match the lockfile: ${location}.`);
      await cp(source, path.join(internal, location), {
        recursive: true,
        filter: async (candidate) => {
          if (path.relative(source, candidate).split(path.sep).some((part) => part === 'node_modules' || part === '.local-browsers')) return false;
          if ((await lstat(candidate)).isSymbolicLink()) throw new Error(`Symbolic links are not supported inside runtime dependency ${location}.`);
          return true;
        },
      });
      runtimePackages++;
    }
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (!await exists(path.join(internal, 'node_modules', name, 'package.json'))) throw new Error(`The package is missing required runtime dependency ${name}.`);
    }
    await copyPortableAssets(internal, browsers);
    compileApplication(root, path.join(internal, 'app'));
    if (!await exists(path.join(internal, 'app', 'operator.js'))) throw new Error('The compiled operator entry point is missing.');
    await writeFile(path.join(internal, 'package.json'), JSON.stringify({
      name: `${manifest.name}-operator`, version: manifest.version, private: true, type: 'module', engines: manifest.engines,
    }, null, 2) + '\n');
    for (const file of ['config.json', 'environments.json', 'LICENSE']) await copyFile(path.join(root, file), path.join(internal, file));
    await copyFile(path.join(operatorDirectory, 'services.xlsx'), path.join(staged, 'services.xlsx'));
    await mkdir(path.join(staged, 'output'));
    await writeFile(path.join(staged, 'Run-TVT.cmd'), launcher);
    await writeFile(path.join(staged, 'START-HERE.txt'), guide);
    for (let attempt = 0; ; attempt++) {
      if (await exists(destination)) throw new Error('The operator folder already exists. The new package was not published.');
      try {
        await rename(staged, destination);
        break;
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (attempt === 10 || code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error;
        // Windows scanners can briefly hold handles on the newly assembled folder.
        await delay(100 * (attempt + 1));
      }
    }
    return { directory: destination, runtimePackages, browserComponents: browsers.length };
  } finally {
    await rm(staged, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function main(): Promise<void> {
  try {
    if (process.argv.length > 3) throw new Error('Usage: npm.cmd run package:operator -- [new-output-directory]');
    const result = await packageOperator(projectRoot, process.argv[2] ? path.resolve(process.argv[2]) : undefined);
    console.log(`Operator folder: ${result.directory}`);
    console.log(`Included Windows x64 Node.js ${process.versions.node}, ${result.runtimePackages} runtime dependencies, and ${result.browserComponents} Chromium components.`);
    console.log('ZIP this generated folder, not the source checkout. No saved sessions, screenshots, old reports, tests, or development tools were included.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Operator packaging failed.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) void main();