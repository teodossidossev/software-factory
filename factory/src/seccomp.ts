// bwrap loads the Codex gate's seccomp filter from fd 3. Host networking lets Codex reach
// OpenAI but also exposes abstract Unix sockets. Block socket(AF_UNIX) while allowing
// socketpair for child stdio. Reject other syscall tables so they cannot bypass this check.
import { type ChildProcess, spawn, type SpawnOptions, type StdioOptions } from 'node:child_process';
import type { Writable } from 'node:stream';

// The Linux sock_filter layout.
export interface BpfInstruction {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

export const BPF_LD_W_ABS = 0x20;
export const BPF_JMP_JEQ_K = 0x15;
export const BPF_JMP_JSET_K = 0x45;
export const BPF_RET_K = 0x06;

// socket takes an int domain. Read the low 32 bits of args[0] on little-endian hosts.
export const SECCOMP_DATA_NR = 0;
export const SECCOMP_DATA_ARCH = 4;
export const SECCOMP_DATA_ARG0 = 16;

export const SECCOMP_RET_EPERM = 0x00050000 | 1;
export const SECCOMP_RET_ALLOW = 0x7fff0000;

export const AF_UNIX = 1;
export const X32_SYSCALL_BIT = 0x40000000;

export const FILTER_ARCHES: Readonly<Record<string, { auditArch: number; socket: number; x32: boolean }>> = {
  x64: { auditArch: 0xc000003e, socket: 41, x32: true },
  arm64: { auditArch: 0xc00000b7, socket: 198, x32: false },
};

export function filterSupports(arch: string): boolean {
  return Object.hasOwn(FILTER_ARCHES, arch);
}

export function filterInstructions(arch: string): BpfInstruction[] {
  const target = filterSupports(arch) ? FILTER_ARCHES[arch] : undefined;
  if (target === undefined) {
    throw new Error(`the gate's socket filter does not support ${arch}`);
  }
  const op = (code: number, k: number, jt = 0, jf = 0): BpfInstruction => ({ code, jt, jf, k });
  const deny = op(BPF_RET_K, SECCOMP_RET_EPERM);
  const allow = op(BPF_RET_K, SECCOMP_RET_ALLOW);
  const x32 = target.x32 ? [op(BPF_JMP_JSET_K, X32_SYSCALL_BIT, 3, 0)] : [];
  return [
    op(BPF_LD_W_ABS, SECCOMP_DATA_ARCH),
    op(BPF_JMP_JEQ_K, target.auditArch, 1, 0),
    deny,
    op(BPF_LD_W_ABS, SECCOMP_DATA_NR),
    ...x32,
    op(BPF_JMP_JEQ_K, target.socket, 0, 3),
    op(BPF_LD_W_ABS, SECCOMP_DATA_ARG0),
    op(BPF_JMP_JEQ_K, AF_UNIX, 0, 1),
    deny,
    allow,
  ];
}

// bwrap expects native sock_filter records. Both supported architectures are little-endian.
export function filterProgram(arch: string = process.arch): Buffer {
  const instructions = filterInstructions(arch);
  const bytes = Buffer.alloc(instructions.length * 8);
  instructions.forEach((instruction, index) => {
    bytes.writeUInt16LE(instruction.code, index * 8);
    bytes.writeUInt8(instruction.jt, index * 8 + 2);
    bytes.writeUInt8(instruction.jf, index * 8 + 3);
    bytes.writeUInt32LE(instruction.k >>> 0, index * 8 + 4);
  });
  return bytes;
}

// Reserve fd 3 for --seccomp. Close it after sending the filter because bwrap reads until EOF.
// Preserve higher descriptors, including the launch approval pipe. Use bwrap's exit to report
// failures on the filter pipe.
export function spawnSeccomped(bwrap: string, wrapper: string[], command: string[], options: SpawnOptions): ChildProcess {
  const program = filterProgram();
  const given: StdioOptions = options.stdio ?? 'pipe';
  const stdio = Array.isArray(given) ? [given[0] ?? 'pipe', given[1] ?? 'pipe', given[2] ?? 'pipe'] : [given, given, given];
  const after = Array.isArray(given) ? given.slice(4) : [];
  const child = spawn(bwrap, [...wrapper, '--', ...command], { ...options, stdio: [...stdio, 'pipe', ...after] });
  const fd3 = child.stdio[3] as Writable | null | undefined;
  fd3?.on('error', () => {});
  fd3?.end(program);
  return child;
}
