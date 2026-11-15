import { Injectable, Logger } from '@nestjs/common';
import {
  Notification,
  createConfiguration,
  createNotificationWithRetry,
} from '@onesignal/node-onesignal';
import { oneSignalConfig } from '../config/one-signal.config';
import { errorMessage, errorStack } from './error.util';

export interface NotifyInput {
  externalUserId: string;
  heading: string;
  content: string;
  data: Record<string, unknown>;
}

@Injectable()
export class OneSignalService {
  private readonly logger = new Logger(OneSignalService.name);
  private readonly config = oneSignalConfig();
  private readonly configuration = createConfiguration({
    restApiKey: this.config.apiKey,
  });

  // Never throws - a push failure must never break the caller's transaction.
  async notify(input: NotifyInput): Promise<void> {
    if (!this.config.appId || !this.config.apiKey) {
      this.logger.warn(
        `OneSignal not configured; skipping push for userId=${input.externalUserId}`,
      );
      return;
    }

    const notification = new Notification();
    notification.app_id = this.config.appId;
    notification.include_aliases = { external_id: [input.externalUserId] };
    notification.target_channel = 'push';
    notification.headings = { en: input.heading };
    notification.contents = { en: input.content };
    notification.data = input.data;

    try {
      const { response, wasReplayed } = await createNotificationWithRetry(
        this.configuration,
        notification,
      );

      if (response.id) {
        this.logger.log(
          `OneSignal notify sent userId=${input.externalUserId} notificationId=${response.id} replayed=${wasReplayed}`,
        );
      } else {
        this.logger.warn(
          `OneSignal notify had no matching subscriber userId=${input.externalUserId} errors=${JSON.stringify(response.errors)}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `OneSignal notify error userId=${input.externalUserId}: ${errorMessage(error)}`,
        errorStack(error),
      );
    }
  }
}
