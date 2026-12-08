import { spawn } from 'node:child_process';
import { access, constants, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism, homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join } from 'node:path';

// Everything the engines reach outside their own code, so a test can stand in
// for the worker: its environment, the network, time and the speech runtime.
export interface Machine {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  arch: string;
  execPath: string;
  cores: number;
  now(): number;
  fetch: typeof fetch;
  // Runs fn after ms, and answers a function that stops it from running.
  later(ms: number, fn: () => void): () => void;
  // The package `name` as installed under the npm prefix `prefix`.
  load(prefix: string, name: string): unknown;
}

export const realMachine: Machine = {
  env: process.env,
  platform: process.platform,
  arch: process.arch,
  execPath: process.execPath,
  cores: availableParallelism(),
  now: () => Date.now(),
  fetch: (input, init) => fetch(input, init),
  later: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
  load: (prefix, name) => createRequire(join(prefix, 'package.json'))(name),
};

export interface Command {
  command: string;
  args: string[];
}

export function homeOf(machine: Machine): string {
  return machine.env.HOME || machine.env.USERPROFILE || homedir();
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function which(machine: Machine, name: string): Promise<string | null> {
  const extensions = machine.platform === 'win32' ? (machine.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const directory of (machine.env.PATH ?? '').split(delimiter)) {
    if (directory === '') continue;
    for (const extension of extensions) {
      const candidate = join(directory, `${name}${extension.toLowerCase()}`);
      if (await executable(candidate)) return candidate;
    }
  }
  return null;
}

async function firstExecutable(paths: readonly string[]): Promise<string | null> {
  for (const path of paths) if (await executable(path)) return path;
  return null;
}

const nodeScript = /\.(c|m)?js$/i;
const windowsLauncher = /\.(cmd|bat)$/i;
const launchedPath = /"(?:\w+=)?%(?:~dp0|dp0%)\\?([^"%]+)"/g;
const nodeItself = /^node(\.exe)?$/i;

// The script a Windows launcher runs, as it names it relative to its own
// directory, past the node.exe it may also name. Null when it names none.
export function shimTarget(text: string): string | null {
  const named = [...text.matchAll(launchedPath)].map((match) => match[1] ?? '').filter((path) => path !== '' && !nodeItself.test(basename(path.replaceAll('\\', '/'))));
  return named.at(-1) ?? null;
}

// How to run the file at path. Windows starts only a program directly, and
// Node refuses to start a .cmd or .bat unasked, so a launcher is answered as
// the script it launches, run by the Node that runs this worker.
async function nodeAware(machine: Machine, path: string): Promise<Command | null> {
  const real = await realpath(path).catch(() => path);
  if (machine.platform === 'win32' && windowsLauncher.test(real)) {
    const target = shimTarget(await readFile(real, 'utf8').catch(() => ''));
    if (target === null) return null;
    const launched = join(dirname(real), ...target.split(/[\\/]/));
    if (windowsLauncher.test(launched) || !(await exists(launched))) return null;
    return nodeAware(machine, launched);
  }
  if (nodeScript.test(real)) return { command: machine.execPath, args: [real] };
  if (machine.platform === 'win32' && extname(real) === '') return null;
  return { command: real, args: [] };
}

// The npm beside the Node that runs this worker comes first: a Frontier build
// carries its own Node with npm, and a PATH's npm may belong to another Node,
// whose addons this one could not load.
export async function locateNpm(machine: Machine): Promise<Command | null> {
  const beside = dirname(machine.execPath);
  const found = (await realpath(join(beside, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')).catch(() => null))
    ?? (await realpath(join(beside, 'node_modules', 'npm', 'bin', 'npm-cli.js')).catch(() => null))
    ?? (await firstExecutable([join(beside, 'npm'), join(beside, 'npm.cmd')]))
    ?? (await which(machine, 'npm'));
  return found ? nodeAware(machine, found) : null;
}

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

export function run(machine: Machine, command: Command, args: readonly string[], options: { cwd: string; timeoutMilliseconds: number }): Promise<Ran> {
  return new Promise((done) => {
    const path = [dirname(machine.execPath), machine.env.PATH ?? ''].filter(Boolean).join(delimiter);
    // Node throws, rather than emitting 'error', for a spawn it refuses outright.
    const child = (() => {
      try {
        return spawn(command.command, [...command.args, ...args], { cwd: options.cwd, env: { ...machine.env, PATH: path }, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (thrown) {
        return thrown instanceof Error ? thrown : new Error(String(thrown));
      }
    })();
    if (child instanceof Error) {
      done({ code: null, stdout: '', stderr: '', error: child.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (ran: Ran) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      done(ran);
    };
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      settle({ code: null, stdout, stderr, error: `it did not finish within ${Math.round(options.timeoutMilliseconds / 1000)} s` });
    }, options.timeoutMilliseconds);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => settle({ code: null, stdout, stderr, error: error.message }));
    child.on('close', (code) => settle({ code, stdout, stderr, error: null }));
  });
}

export function lastLines(text: string, count = 3): string {
  return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).slice(-count).join(' ').slice(0, 400);
}

export function messageOf(thrown: unknown): string {
  if (!(thrown instanceof Error)) return String(thrown);
  const cause = (thrown as { cause?: { code?: unknown; message?: unknown } }).cause;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  const detail = typeof cause?.message === 'string' ? cause.message : '';
  const why = detail !== '' ? detail : code;
  return why === '' || thrown.message.includes(why) ? thrown.message : `${thrown.message}: ${why}`;
}
