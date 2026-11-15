export interface OneSignalConfig {
  appId: string;
  apiKey: string;
}

export const oneSignalConfig = (): OneSignalConfig => ({
  appId: process.env.ONESIGNAL_APP_ID ?? '',
  apiKey: process.env.ONESIGNAL_API_KEY ?? '',
});
