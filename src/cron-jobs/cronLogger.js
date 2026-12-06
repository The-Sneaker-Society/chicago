import cron from 'node-cron';
import { sendEmail } from '../utils/sendEmail';

const emailCron = cron.schedule('0 6 * * *', () => {
  // Sending the email
  sendEmail(
    'Thank You',
    'alanisyates96@gmail.com',
    { time: new Date().toLocaleString() },
    'src/emails/test.html'
  ).catch((err) => console.error('[cronLogger] email failed:', err?.message || err));
});
export default emailCron;
