// Runs inside the E2E sandbox and relays loopback ports through <dir>/<port>.sock.
// The runner copies this file into the sandbox, so use only Node built-ins.
// Bind listeners before the start script can signal readiness on fd 3, or a failed bind
// could look like a command that started.
// With --ending, append the child's exit code or signal on fd 3 to distinguish exit 143
// from SIGTERM, which both produce status 143.
import { spawn } from 'node:child_process';
import { closeSync, writeSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { constants } from 'node:os';
import { join } from 'node:path';

// IPv6 loopback is optional in the sandbox network namespace.
const NO_IPV6 = ['EADDRNOTAVAIL', 'EAFNOSUPPORT'];

const SHELL = '/bin/sh';

function joinSockets(a: Socket, b: Socket): void {
  a.pipe(b);
  b.pipe(a);
  const both = (): void => {
    a.destroy();
    b.destroy();
  };
  a.on('error', both).on('close', both);
  b.on('error', both).on('close', both);
}

function listen(host: string, port: number, path: string): Promise<Server> {
  const server = createServer({ allowHalfOpen: true }, (socket) => joinSockets(socket, createConnection({ path, allowHalfOpen: true })));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port }, () => {
      server.off('error', reject);
      // Keep the bound listener after an accept error such as EMFILE.
      server.on('error', () => undefined);
      resolve(server);
    });
  });
}

// Before the start handshake, the runner can quote this stderr line as the failure reason.
const fail = (message: string): never => {
  process.stderr.write(`e2e-forward: ${message}\n`);
  process.exit(1);
};

const ENDING = '--ending';

const endingRecord = (code: number | null, signal: NodeJS.Signals | null): string | undefined => (code !== null ? `\nexit ${code}\n` : signal !== null ? `\nsignal ${signal}\n` : undefined);

async function main(args: string[]): Promise<void> {
  const targetMode = args[1] === ENDING;
  const firstPort = targetMode ? 2 : 1;
  const split = args.indexOf('--');
  const dir = args[0];
  const ports = args.slice(firstPort, split).map(Number);
  const command = args.slice(split + 1);
  if (split < firstPort || dir === undefined || (!targetMode && ports.length === 0) || command[0] !== SHELL || (targetMode && command.length < 2)
    || ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
    fail(targetMode ? `usage: e2e-forward <run directory> ${ENDING} [<port>...] -- ${SHELL} <argument>...` : `usage: e2e-forward <run directory> <port>... -- ${SHELL} <argument>...`);
  }
  for (const port of ports) {
    const path = join(dir!, `${port}.sock`);
    await listen('127.0.0.1', port, path).catch((error: NodeJS.ErrnoException) => fail(`cannot listen on 127.0.0.1:${port}: ${error.code ?? error.message}`));
    await listen('::1', port, path).catch((error: NodeJS.ErrnoException) => {
      if (!NO_IPV6.includes(error.code ?? '')) {
        fail(`cannot listen on [::1]:${port}: ${error.code ?? error.message}`);
      }
    });
  }
  const child = spawn('/bin/sh', command.slice(1), { stdio: ['inherit', 'inherit', 'inherit', 3] });
  if (!targetMode) {
    closeSync(3);
  }
  child.once('error', (error) => fail(`cannot run ${SHELL}: ${error.message}`));
  child.once('exit', (code, signal) => {
    const record = targetMode ? endingRecord(code, signal) : undefined;
    if (record !== undefined) {
      try {
        writeSync(3, record);
      } catch (error) {
        // The target cannot prove a normal exit without this record.
        process.stderr.write(`e2e-forward: cannot write the ending: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}\n`);
      }
    }
    process.exit(code ?? 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0)));
  });
}

await main(process.argv.slice(2));
