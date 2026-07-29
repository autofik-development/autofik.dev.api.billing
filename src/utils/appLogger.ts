import { ConsoleLogger } from '@nestjs/common';

const SILENCED_CONTEXTS = new Set([
  'InstanceLoader',
  'RoutesResolver',
  'RouterExplorer',
]);

export class AppLogger extends ConsoleLogger {
  log(message: unknown, context?: string): void {
    if (context && SILENCED_CONTEXTS.has(context)) {
      return;
    }

    super.log(message, context);
  }
}
