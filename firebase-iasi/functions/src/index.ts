import { initializeApp } from 'firebase-admin/app';
import { onRequest } from 'firebase-functions/v2/https';
import { createApp } from './app';

if (process.env.FUNCTIONS_EMULATOR === 'true' && (!process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.FIRESTORE_EMULATOR_HOST)) {
  throw new Error('Auth and Firestore emulators must both be running.');
}
initializeApp();
export const api = onRequest({ secrets: ['IASI_MAIL_API_KEY', 'IASI_STRIPE_SECRET_KEY', 'IASI_STRIPE_WEBHOOK_SECRET', 'IASI_INTEGRATION_KEY'], region: 'europe-west1', invoker: 'parcare-aeroport-iasi@appspot.gserviceaccount.com', minInstances: 0, maxInstances: 5, concurrency: 20 }, createApp());

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { expireOnlineHolds } from './commerce/online-payment';
import { processNotificationJobs } from './commerce/service';
import { resumeDeletions } from './commerce/deletion-preview';
export const notificationReminders = onSchedule({schedule:'every 15 minutes',region:'europe-west1',timeZone:'Europe/Bucharest',maxInstances:1}, async () => {
  await Promise.all([processNotificationJobs(100), resumeDeletions()]);
});
export const expireOnlinePaymentHolds = onSchedule({schedule:'every 5 minutes',region:'europe-west1',timeZone:'Europe/Bucharest',maxInstances:1,secrets:['IASI_STRIPE_SECRET_KEY']}, async () => { await expireOnlineHolds(50); });
