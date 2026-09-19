import { Global, Module } from '@nestjs/common';
import { OneSignalService } from './oneSignalUtils';

@Global()
@Module({
  providers: [OneSignalService],
  exports: [OneSignalService],
})
export class NotificationModule {}
