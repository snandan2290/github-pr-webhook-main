export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';

export class Logger {
  constructor(private readonly scope: string) {}

  private log(level: LogLevel, message: string, meta?: any) {
    const base = `${level} [${this.scope}] ${message}`;

    if (meta) {
      console.log(base, meta);
    } else {
      console.log(base);
    }
  }

  info(message: string, meta?: any) {
    this.log('INFO', message, meta);
  }

  warn(message: string, meta?: any) {
    this.log('WARN', message, meta);
  }

  error(message: string, meta?: any) {
    this.log('ERROR', message, meta);
  }

  debug(message: string, meta?: any) {
    this.log('DEBUG', message, meta);
  }  
}
