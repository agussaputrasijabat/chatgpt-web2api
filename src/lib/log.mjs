const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;

  const emit = (name, args) => {
    if (LEVELS[name] < threshold) return;
    const line = `[${new Date().toISOString()}] ${name.toUpperCase()}`;
    const method = name === 'debug' || name === 'info' ? 'log' : name;
    console[method](line, ...args);
  };

  return {
    level,
    debug: (...args) => emit('debug', args),
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
  };
}
