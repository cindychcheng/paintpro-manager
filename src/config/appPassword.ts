// Imported first by simple-app.ts, so a missing or invalid APP_PASSWORD stops the process
// before the database is opened or the server listens.
import { resolveAppPassword } from '../middleware/sharedPassword';

export const APP_PASSWORD: string | null = (() => {
  try {
    return resolveAppPassword(process.env);
  } catch (error) {
    console.error(`❌ ${(error as Error).message}`);
    throw error;
  }
})();
