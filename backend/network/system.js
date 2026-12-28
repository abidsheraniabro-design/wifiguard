import { execFile } from 'node:child_process';

/**
 * Run a local command without a shell. Never throws for non-zero exits: callers
 * inspect `code` and `stderr`, which keeps firewall probing and remote checks simple.
 */
export class LocalRunner {
  async run(cmd, args = [], { timeoutMs = 8000, input, env } = {}) {
    return new Promise((resolve) => {
      const child = execFile(
        cmd,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          encoding: 'utf8',
          env: env ? { ...process.env, ...env } : process.env,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
            return;
          }
          const code = typeof error.code === 'number' ? error.code : 1;
          resolve({
            code,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            error: typeof error.code === 'string' ? error.code : undefined,
          });
        },
      );
      if (input !== undefined) {
        child.stdin?.end(input);
      }
    });
  }
}

/** Quote one argument for a POSIX shell. Used only when tunneling commands through SSH. */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/**
 * Run commands on a remote OpenWrt/Linux box over key-based SSH.
 * `target` is passed to ssh, e.g. root@192.168.1.1.
 */
export class SshRunner {
  constructor(target, { local = new LocalRunner(), sshOptions = [] } = {}) {
    this.target = target;
    this.local = local;
    this.sshOptions = sshOptions;
  }

  async run(cmd, args = [], opts = {}) {
    const remote = [cmd, ...args].map(shellQuote).join(' ');
    return this.local.run(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=5',
        '-o', 'StrictHostKeyChecking=accept-new',
        ...this.sshOptions,
        this.target,
        remote,
      ],
      opts,
    );
  }
}

export function commandSucceeded(result) {
  return Boolean(result) && result.code === 0;
}

export function commandMissing(result) {
  return Boolean(result) && (result.code === 127 || /ENOENT|not found|No such file/i.test(`${result.error ?? ''} ${result.stderr ?? ''}`));
}
