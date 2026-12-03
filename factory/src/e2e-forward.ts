// The forwarder inside the e2e command's sandbox (src/e2e-command.ts): bwrap's command when a run
// is given host ports. Its argv: the run directory, the ports, "--", then the start script's argv.
// For every port P it listens on 127.0.0.1:P and, where the sandbox's network namespace has it,
// [::1]:P, and pipes each connection it accepts to the Unix socket <run directory>/<P>.sock, behind
// which the runner's bridge connects to the host's 127.0.0.1:P and nowhere else. Only once every
// listener is bound does it run the start script as its child, fd 3 passed on, so "started" still
// means that the command started; a listener it cannot bind ends it with exit 1 before that. It
// exits with the command's exit code, 128 plus the signal's number when a signal ended it. The
// runner copies it into the run directory and runs it with its own Node, so it imports only node:
// modules and nothing of the factory.
import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { constants } from 'node:os';
import { join } from 'node:path';

// The errors of a [::1] listener in a namespace without IPv6: that address is left out.
const NO_IPV6 = ['EADDRNOTAVAIL', 'EAFNOSUPPORT'];

// The program of the start script, the first word after "--".
const SHELL = '/bin/sh';

// Pipes two connections into each other; either one ending ends the other's writing, an error or a
// close of either destroys both. (The runner's bridge has its own copy: this file imports nothing.)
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

// Listens on host:port, each connection piped to the socket at path; resolves when bound.
function listen(host: string, port: number, path: string): Promise<Server> {
  const server = createServer({ allowHalfOpen: true }, (socket) => joinSockets(socket, createConnection({ path, allowHalfOpen: true })));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port }, () => {
      server.off('error', reject);
      // A connection it could not accept (EMFILE) fails that connection only.
      server.on('error', () => undefined);
      resolve(server);
    });
  });
}

// Ends the forwarder with exit 1 and one line on stderr, which the runner quotes as the reason the
// sandbox did not start.
const fail = (message: string): never => {
  process.stderr.write(`e2e-forward: ${message}\n`);
  process.exit(1);
};

// Binds every listener, then runs the command and exits as it does. The socket of a port is named
// as the runner names it (socketPath, src/e2e-command.ts).
async function main(args: string[]): Promise<void> {
  const split = args.indexOf('--');
  const dir = args[0];
  const ports = args.slice(1, split).map(Number);
  const command = args.slice(split + 1);
  // The start script is always run by /bin/sh: no other program after "--".
  if (split < 1 || dir === undefined || ports.length === 0 || command[0] !== SHELL || ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
    fail(`usage: e2e-forward <run directory> <port>... -- ${SHELL} <argument>...`);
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
  // The child holds fd 3 now: the runner reads "started" from it and nothing else.
  closeSync(3);
  child.once('error', (error) => fail(`cannot run ${SHELL}: ${error.message}`));
  child.once('exit', (code, signal) => {
    process.exit(code ?? 128 + (signal === null ? 0 : (constants.signals[signal] ?? 0)));
  });
}

await main(process.argv.slice(2));
