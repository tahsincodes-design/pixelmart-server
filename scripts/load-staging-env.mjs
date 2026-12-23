import dotenv from 'dotenv';

// Select this file before the server modules load. env.ts uses the same path,
// so its dotenv initialization cannot fall back to the production .env file.
process.env.PIXELMART_ENV_FILE = '.env.staging';
const result = dotenv.config({ path: process.env.PIXELMART_ENV_FILE });
if (result.error) {
  throw new Error('Unable to load the staging environment file.');
}
