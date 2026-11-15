import { Global, Module } from '@nestjs/common';
import { OneSignalService } from './one-signal.service';

@Global()
@Module({
  providers: [OneSignalService],
  exports: [OneSignalService],
})
export class NotificationModule {}
