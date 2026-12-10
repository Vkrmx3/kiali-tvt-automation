import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { packageOperator } from '../scripts/package-operator.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, rename: vi.fn(original.rename) };
});

let directory: string;
beforeEach(async () => { directory = await mkdtemp(path.join(os.tmpdir(), 'tvt-package-')); });
afterEach(async () => {
  vi.mocked(rename).mockReset();
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const browserDirectories = ['chromium-123', 'chromium_headless_shell-123', 'ffmpeg-456', 'winldd-789'];

async function sourceProject(): Promise<string> {
  const root = path.join(directory, 'source project');
  const browserCache = path.join(directory, 'browser cache');
  for (const browser of [...browserDirectories, 'firefox-999']) {
    await mkdir(path.join(browserCache, browser), { recursive: true });
    await writeFile(path.join(browserCache, browser, 'INSTALLATION_COMPLETE'), '');
    await writeFile(path.join(browserCache, browser, 'payload.txt'), browser);
  }
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'fixture-tvt', version: '1.0.0', type: 'module', dependencies: { 'runtime-dep': '1.0.0', playwright: '1.0.0' }, devDependencies: { 'dev-only': '1.0.0' } }),
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: {
      '': { name: 'fixture-tvt' },
      'node_modules/runtime-dep': { version: '1.0.0' },
      'node_modules/playwright': { version: '1.0.0' },
      'node_modules/dev-only': { version: '1.0.0', dev: true },
    } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, types: [], noEmit: true }, include: ['src/**/*.ts', 'tests/**/*.ts'] }),
    'src/operator.ts': [
      'import { value } from "runtime-dep";',
      'declare const process: { execPath: string; env: Record<string, string | undefined> };',
      'console.log(value); console.log(process.execPath); console.log(process.env.PLAYWRIGHT_BROWSERS_PATH);',
    ].join('\n'),
    'tests/not-shipped.test.ts': 'const invalid: number = "Not an application source file";',
    'node_modules/runtime-dep/package.json': JSON.stringify({ name: 'runtime-dep', version: '1.0.0', type: 'module', main: 'index.js', types: 'index.d.ts' }),
    'node_modules/runtime-dep/index.js': 'export const value = "ISOLATED_PACKAGE_OK";',
    'node_modules/runtime-dep/index.d.ts': 'export declare const value: string;',
    'node_modules/playwright/package.json': JSON.stringify({ name: 'playwright', version: '1.0.0', type: 'module' }),
    'node_modules/playwright/cli.js': [
      'import path from "node:path";',
      'if (process.argv.slice(2).join(" ") !== "install --dry-run chromium") process.exit(42);',
      `for (const name of ${JSON.stringify(browserDirectories)}) console.log("Browser\\n  Install location:    " + path.join(${JSON.stringify(browserCache)}, name));`,
    ].join('\n'),
    'node_modules/playwright/.local-browsers/unselected-browser/private.txt': 'DO_NOT_SHIP_UNSELECTED_BROWSER',
    'node_modules/dev-only/package.json': JSON.stringify({ name: 'dev-only', version: '1.0.0' }),
    'config.json': JSON.stringify({ fixture: 'config' }),
    'environments.json': JSON.stringify({ fixture: 'profiles' }),
    'services.xlsx': 'operator input bytes',
    'LICENSE': 'Fixture license',
    'auth/kiali-session.json': 'DO_NOT_SHIP_SESSION',
    'temp/screenshot.png': 'DO_NOT_SHIP_EVIDENCE',
    'output/old-report.xlsx': 'DO_NOT_SHIP_OLD_REPORT',
    '.env': 'DO_NOT_SHIP_SETTINGS',
  };
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), contents);
  }
  return root;
}

function runLauncher(root: string) {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['path', 'node_path', 'node_options', 'playwright_browsers_path'].includes(key.toLowerCase())));
  const systemDirectory = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  environment.Path = systemDirectory;
  environment.LOCALAPPDATA = path.join(directory, 'fresh user');
  environment.PLAYWRIGHT_BROWSERS_PATH = path.join(directory, 'unrelated browser cache');
  const execution = promisify(execFile)(path.join(systemDirectory, 'cmd.exe'), ['/d', '/c', 'Run-TVT.cmd'], {
    cwd: root, env: environment, windowsHide: true, timeout: 30000,
  });
  execution.child.stdin?.end('\r\n');
  return execution;
}

describe.runIf(process.platform === 'win32' && process.arch === 'x64')('operator distribution', () => {
  it('runs a relocated package without system Node or a user browser cache and excludes source-project state', async () => {
    const root = await sourceProject();
    const destination = path.join(root, 'dist', 'TVT');
    const result = await packageOperator(root, destination);
    expect(result.directory).toBe(destination);
    expect((await readdir(destination)).sort()).toEqual(['Run-TVT.cmd', 'START-HERE.txt', '_internal', 'output', 'services.xlsx']);
    expect(await readFile(path.join(destination, 'services.xlsx'))).toEqual(await readFile(path.join(root, 'services.xlsx')));
    expect(await readdir(path.join(destination, 'output'))).toEqual([]);
    expect(await readFile(path.join(destination, '_internal', 'config.json'))).toEqual(await readFile(path.join(root, 'config.json')));
    expect((await readdir(path.join(destination, '_internal', 'node_modules'))).sort()).toEqual(['playwright', 'runtime-dep']);
    expect(await readdir(path.join(destination, '_internal', 'app'))).toEqual(['operator.js']);
    expect(await readdir(path.join(destination, '_internal', 'runtime'))).toEqual(['LICENSE', 'node.exe']);
    expect((await readdir(path.join(destination, '_internal', 'browsers'))).sort()).toEqual([...browserDirectories].sort());
    await expect(lstat(path.join(destination, '_internal', 'node_modules', 'playwright', '.local-browsers'))).rejects.toThrow();
    for (const excluded of ['auth', 'temp', 'tests', 'src', '.env']) {
      await expect(lstat(path.join(destination, excluded))).rejects.toThrow();
      await expect(lstat(path.join(destination, '_internal', excluded))).rejects.toThrow();
    }
    const launcher = await readFile(path.join(destination, 'Run-TVT.cmd'), 'utf8');
    expect(launcher).toContain('_internal\\app\\operator.js');
    expect(launcher).toContain('--data-directory "%~dp0."');
    expect(launcher).not.toContain('tsx');
    const moved = path.join(directory, 'operator folder with spaces');
    await rename(destination, moved);
    const output = await runLauncher(moved);
    expect(output.stdout).toContain('ISOLATED_PACKAGE_OK');
    expect(output.stdout).toContain(path.join(moved, '_internal', 'runtime', 'node.exe'));
    expect(output.stdout).toContain(path.join(moved, '_internal', 'browsers'));
    await rm(path.join(moved, '_internal', 'runtime', 'node.exe'), { recursive: true, maxRetries: 10, retryDelay: 100 });
    await expect(runLauncher(moved)).rejects.toMatchObject({
      code: 1, stdout: expect.stringContaining('portable runtime is missing'),
    });
  });

  it('never overwrites an existing operator folder', async () => {
    const root = await sourceProject();
    const destination = path.join(directory, 'existing operator folder');
    await mkdir(destination);
    await writeFile(path.join(destination, 'services.xlsx'), 'operator edits');
    await expect(packageOperator(root, destination)).rejects.toThrow('already exists');
    expect(await readFile(path.join(destination, 'services.xlsx'), 'utf8')).toBe('operator edits');
  });

  it('packages the outer workbook when the development application lives under _internal', async () => {
    const root = await sourceProject();
    const operatorDirectory = path.join(directory, 'operator root');
    const applicationDirectory = path.join(operatorDirectory, '_internal');
    await mkdir(operatorDirectory);
    await rename(root, applicationDirectory);
    await rename(path.join(applicationDirectory, 'services.xlsx'), path.join(operatorDirectory, 'services.xlsx'));
    const destination = path.join(applicationDirectory, 'dist', 'TVT');
    await packageOperator(applicationDirectory, destination);
    expect(await readFile(path.join(destination, 'services.xlsx'), 'utf8')).toBe('operator input bytes');
    expect((await readdir(operatorDirectory)).sort()).toEqual(['_internal', 'services.xlsx']);
  });

  it('does not leave a partial package when a required runtime dependency is missing', async () => {
    const root = await sourceProject();
    const destination = path.join(directory, 'incomplete');
    await rm(path.join(root, 'node_modules', 'runtime-dep'), { recursive: true });
    await expect(packageOperator(root, destination)).rejects.toThrow();
    await expect(readdir(destination)).rejects.toThrow();
  });

  it.each(['chromium-123', 'chromium_headless_shell-123'])('refuses an incomplete %s installation without publishing a partial package', async (browser) => {
    const root = await sourceProject();
    const destination = path.join(directory, 'incomplete browser package');
    await rm(path.join(directory, 'browser cache', browser, 'INSTALLATION_COMPLETE'));
    await expect(packageOperator(root, destination)).rejects.toThrow('playwright install chromium');
    await expect(readdir(destination)).rejects.toThrow();
  });

  it('refuses an unrecognized Playwright install plan rather than shipping without browsers', async () => {
    const root = await sourceProject();
    const destination = path.join(directory, 'unknown browser package');
    await writeFile(path.join(root, 'node_modules', 'playwright', 'cli.js'), 'console.log("Unknown install plan");');
    await expect(packageOperator(root, destination)).rejects.toThrow('Playwright Chromium install plan');
    await expect(readdir(destination)).rejects.toThrow();
  });

  it('publishes the complete package after a temporary Windows lock is released', async () => {
    const root = await sourceProject();
    const destination = path.join(directory, 'temporarily locked');
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('Temporary Windows lock'), { code: 'EPERM' }));
    await packageOperator(root, destination);
    expect(await readFile(path.join(destination, 'services.xlsx'), 'utf8')).toBe('operator input bytes');
    expect(await readdir(path.join(destination, '_internal', 'runtime'))).toContain('node.exe');
  });

  it.each(['EPERM', 'EIO'])('surfaces a persistent %s publication failure without leaving a partial release', async (code) => {
    const root = await sourceProject();
    const destination = path.join(directory, 'failed publication');
    const failure = Object.assign(new Error('Publication blocked'), { code });
    vi.mocked(rename).mockRejectedValue(failure);
    await expect(packageOperator(root, destination)).rejects.toBe(failure);
    await expect(lstat(destination)).rejects.toThrow();
    expect((await readdir(directory)).filter((name) => name.startsWith('.tvt-package-'))).toEqual([]);
    if (code === 'EIO') expect(rename).toHaveBeenCalledTimes(1);
  });

  it('preserves the destination when another build wins during a Windows lock retry', async () => {
    const root = await sourceProject();
    const destination = path.join(directory, 'another release');
    vi.mocked(rename).mockImplementationOnce(async () => {
      await mkdir(destination);
      await writeFile(path.join(destination, 'services.xlsx'), 'other release workbook');
      throw Object.assign(new Error('Temporary Windows lock'), { code: 'EPERM' });
    });
    await expect(packageOperator(root, destination)).rejects.toThrow('already exists');
    expect(await readFile(path.join(destination, 'services.xlsx'), 'utf8')).toBe('other release workbook');
    expect(await readdir(destination)).toEqual(['services.xlsx']);
  });
});