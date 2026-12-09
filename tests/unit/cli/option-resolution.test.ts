import { describe, expect, it } from 'bun:test';
import { parseCliArgs, resolveHost, resolvePort, resolveRoutesDir } from '../../../src/cli/option-resolution';

describe('parseCliArgs', () => {
  it('returns defaults with an empty explicit set when no options are passed', () => {
    const result = parseCliArgs([]);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.args.values).toEqual({
      port: '3000',
      host: 'localhost',
      routes: './routes',
      watch: true,
      cors: undefined,
      config: undefined,
      help: false,
      version: false,
    });
    expect(result.args.positionals).toEqual([]);
    expect(result.args.explicit.size).toBe(0);
  });

  it('detects --no-watch as an explicit watch=false (allowNegative)', () => {
    const result = parseCliArgs(['--no-watch']);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.args.values.watch).toBe(false);
    expect(result.args.explicit.has('watch')).toBe(true);
  });

  it('detects --no-cors as an explicit cors=false', () => {
    const result = parseCliArgs(['--no-cors']);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.args.values.cors).toBe(false);
    expect(result.args.explicit.has('cors')).toBe(true);
  });

  it('detects --cors as an explicit cors=true', () => {
    const result = parseCliArgs(['--cors']);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.args.values.cors).toBe(true);
    expect(result.args.explicit.has('cors')).toBe(true);
  });

  it.each([
    [['-p8080']],
    [['--port=8080']],
    [['-p', '8080']],
  ])('marks port explicit for %s (token-based, not string matching)', (tokens) => {
    const result = parseCliArgs(tokens);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.args.values.port).toBe('8080');
    expect(result.args.explicit.has('port')).toBe(true);
  });

  it('marks host explicit for -H and treats -h as help', () => {
    const host = parseCliArgs(['-H', '0.0.0.0']);
    expect(host.ok).toBe(true);
    if (!host.ok) {
      return;
    }
    expect(host.args.values.host).toBe('0.0.0.0');
    expect(host.args.explicit.has('host')).toBe(true);

    const help = parseCliArgs(['-h']);
    expect(help.ok).toBe(true);
    if (!help.ok) {
      return;
    }
    expect(help.args.values.help).toBe(true);
    expect(help.args.values.host).toBe('localhost');
  });

  it('parses -h <value> as help plus a positional (CLI renders the hint)', () => {
    const result = parseCliArgs(['-h', '0.0.0.0']);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.args.values.help).toBe(true);
    expect(result.args.positionals).toEqual(['0.0.0.0']);
  });

  // VEC-147: `-h=<value>` and `-h<value>`, the old `--host` spelling with the value attached, parse
  // as `-h <value>`, so the CLI gives them the same hint.
  it.each([
    [['-h=1.2.3.4'], ['1.2.3.4'], false],
    [['-h0.0.0.0'], ['0.0.0.0'], false],
    [['-h::1'], ['::1'], false],
    [['start', '-hlocalhost'], ['start', 'localhost'], true],
    [['dev', '-h=0.0.0.0', '--port', '0'], ['dev', '0.0.0.0'], true],
  ])('parses %p like -h <value>', (argv, positionals, hValueAfterCommand) => {
    const result = parseCliArgs(argv);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.args.values.help).toBe(true);
    expect(result.args.values.host).toBe('localhost');
    expect(result.args.positionals).toEqual(positionals);
    expect(result.args.hGiven).toBe(true);
    expect(result.args.hValueAfterCommand).toBe(hValueAfterCommand);
  });

  it('keeps short flags grouped after -h as flags, not an attached value', () => {
    const grouped = parseCliArgs(['-hv']);
    expect(grouped.ok).toBe(true);
    if (grouped.ok) {
      expect(grouped.args.values).toMatchObject({ help: true, version: true });
      expect(grouped.args.positionals).toHaveLength(0);
    }

    const withValue = parseCliArgs(['-hp8080']);
    expect(withValue.ok).toBe(true);
    if (withValue.ok) {
      expect(withValue.args.values).toMatchObject({ help: true, port: '8080' });
      expect(withValue.args.positionals).toHaveLength(0);
    }
  });

  it('leaves -h<value> after -- as a positional, and never splits off a value starting with -', () => {
    const afterTerminator = parseCliArgs(['start', '--', '-h0.0.0.0']);
    expect(afterTerminator.ok).toBe(true);
    if (afterTerminator.ok) {
      expect(afterTerminator.args.values.help).toBe(false);
      expect(afterTerminator.args.positionals).toEqual(['start', '-h0.0.0.0']);
    }

    const dashValue = parseCliArgs(['-h-p', '8080']);
    expect(dashValue.ok).toBe(false);
  });

  it('reports -h given only for -h, not --help', () => {
    const hGiven = (argv: string[]) => {
      const result = parseCliArgs(argv);
      return result.ok && result.args.hGiven;
    };

    expect(hGiven(['-h'])).toBe(true);
    expect(hGiven(['dev', '-wh'])).toBe(true);
    expect(hGiven(['--help'])).toBe(false);
    expect(hGiven(['--help', '0.0.0.0', 'start'])).toBe(false);
    expect(hGiven([])).toBe(false);
  });

  it('parses --help and --version/-v flags', () => {
    const help = parseCliArgs(['--help']);
    expect(help.ok).toBe(true);
    if (help.ok) {
      expect(help.args.values.help).toBe(true);
    }

    const version = parseCliArgs(['--version']);
    expect(version.ok).toBe(true);
    if (version.ok) {
      expect(version.args.values.version).toBe(true);
    }

    const short = parseCliArgs(['-v']);
    expect(short.ok).toBe(true);
    if (short.ok) {
      expect(short.args.values.version).toBe(true);
    }
  });

  it('keeps the command positional', () => {
    const result = parseCliArgs(['dev', '--no-watch']);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    expect(result.args.positionals).toEqual(['dev']);
    expect(result.args.values.watch).toBe(false);
  });

  it('returns an error shape for unknown flags instead of throwing', () => {
    const result = parseCliArgs(['--bogus']);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }

    expect(result.error.code).toBe('ERR_PARSE_ARGS_UNKNOWN_OPTION');
    expect(result.error.message).toContain('--bogus');
  });
});

describe('CLI option resolution', () => {
  describe('resolvePort', () => {
    it('uses CLI port when explicitly provided', () => {
      expect(resolvePort(9000, true, '3001')).toBe(3001);
    });

    it('uses config port when CLI port is not provided', () => {
      expect(resolvePort(9000, false, '3000')).toBe(9000);
    });

    it('treats null config port as missing and falls back to CLI default', () => {
      expect(resolvePort(null, false, '3000')).toBe(3000);
    });

    it('throws for invalid port values', () => {
      expect(() => resolvePort(null, true, 'abc')).toThrow('Invalid port value: abc');
      expect(() => resolvePort(70000, false, '3000')).toThrow('Invalid port value: 70000');
      for (const bad of ['3000abc', '8080.5', '1e3', '', '   ', '-1', '0x10']) {
        expect(() => resolvePort(null, true, bad)).toThrow(`Invalid port value: ${bad}`);
      }
    });
  });

  describe('resolveHost', () => {
    it('uses CLI host when explicitly provided', () => {
      expect(resolveHost('api.local', true, '0.0.0.0')).toBe('0.0.0.0');
    });

    it('uses config host when CLI host is not provided', () => {
      expect(resolveHost('api.local', false, 'localhost')).toBe('api.local');
    });

    it('treats null config host as missing and falls back to CLI default', () => {
      expect(resolveHost(null, false, 'localhost')).toBe('localhost');
    });
  });

  describe('resolveRoutesDir', () => {
    it('uses CLI routes when explicitly provided', () => {
      expect(resolveRoutesDir('./config-routes', true, './cli-routes')).toBe('./cli-routes');
    });

    it('uses config routes when CLI routes are not provided', () => {
      expect(resolveRoutesDir('./config-routes', false, './routes')).toBe('./config-routes');
    });

    it('falls back to CLI default routes when config routes are nullish', () => {
      expect(resolveRoutesDir(null, false, './routes')).toBe('./routes');
      expect(resolveRoutesDir(undefined, false, './routes')).toBe('./routes');
    });
  });
});
