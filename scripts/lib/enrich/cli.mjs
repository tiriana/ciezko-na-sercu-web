export const STAGES = ['weak', 'radio', 'context', 'shazam', 'albums', 'topics', 'summary', 'prune'];

const splitKeys = (value) =>
  String(value ?? '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);

export const parseArgs = (argv) => {
  const opts = {
    write: false,
    pending: false,
    allNotOk: false,
    allNonFrozen: false,
    rotate: 0,
    includePartial: false,
    json: false,
    list: false,
    force: false,
    relabelRaw: false,
    limit: 0,
    minSpeechSec: 25,
    model: process.env.ENRICH_MODELS ?? '',
    only: [],
    wanted: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      opts.wanted.push(...splitKeys(token));
      continue;
    }
    const [name, inline] = token.slice(2).split('=', 2);
    const value = () => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`Brak wartości dla --${name}`);
      index += 1;
      return next;
    };
    switch (name) {
      case 'write':
        opts.write = true;
        break;
      case 'pending':
        opts.pending = true;
        break;
      case 'all-not-ok':
        opts.allNotOk = true;
        break;
      case 'all-non-frozen':
        opts.allNonFrozen = true;
        break;
      case 'rotate': {
        const size = Number.parseInt(value(), 10);
        if (!(size > 0)) throw new Error('--rotate musi być dodatnią liczbą');
        opts.rotate = size;
        break;
      }
      case 'include-partial':
        opts.includePartial = true;
        break;
      case 'json':
        opts.json = true;
        break;
      case 'list':
        opts.list = true;
        break;
      case 'force':
        opts.force = true;
        break;
      case 'relabel-raw':
        opts.relabelRaw = true;
        break;
      case 'episodes':
        opts.wanted.push(...splitKeys(value()));
        break;
      case 'only':
        opts.only.push(...splitKeys(value()));
        break;
      case 'limit':
        opts.limit = Number.parseInt(value(), 10) || 0;
        break;
      case 'min':
        opts.minSpeechSec = Number(value());
        if (!(opts.minSpeechSec > 0)) throw new Error('--min musi być dodatnią liczbą sekund');
        break;
      case 'model':
        opts.model = value();
        break;
      default:
        throw new Error(`Nieznana opcja: --${name}`);
    }
  }
  opts.only = [...new Set(opts.only)];
  const unknown = opts.only.filter((name) => !STAGES.includes(name));
  if (unknown.length > 0) throw new Error(`Nieznany etap: ${unknown.join(', ')} (dostępne: ${STAGES.join(', ')})`);
  if (opts.pending && opts.force && opts.wanted.length === 0 && opts.limit === 0) {
    throw new Error('--force z --pending wymaga --episodes albo --limit');
  }
  return opts;
};
