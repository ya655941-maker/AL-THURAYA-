const config = {
  appId: 'com.thuraya.messenger',
  appName: 'AL THURAYA - الثريا',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
    cleartext: false,
    // For AppMama / APK connecting to the live hosted server, uncomment:
    // url: 'https://ais-pre-civwahdhd75nkqxoggcjqz-699227324877.europe-west3.run.app',
  },
  plugins: {
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
    SplashScreen: {
      launchShowDuration: 1500,
      backgroundColor: '#0B1114',
      showSpinner: false,
    },
  },
};

export default config;
