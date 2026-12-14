import fs from 'fs';
import path from 'path';

export const DB_FILE_NAME = 'painting_business.db';

export interface PathEnv {
  [key: string]: string | undefined;
  DATABASE_PATH?: string;
  RAILWAY_VOLUME_MOUNT_PATH?: string;
  RAILWAY_ENVIRONMENT?: string;
  NODE_ENV?: string;
}

/**
 * Production means NODE_ENV=production or running on Railway (Railway sets RAILWAY_ENVIRONMENT
 * on every deploy). NODE_ENV alone is not enough: simple-app.ts sets it only after its imports,
 * so it can still be unset when this module loads.
 */
export function isProductionEnv(env: PathEnv): boolean {
  return env.NODE_ENV === 'production' || Boolean(env.RAILWAY_ENVIRONMENT);
}

/** Throws unless dir exists, is a directory and is writable. Never creates it. */
export function assertWritableDir(dir: string): void {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(dir);
  } catch {
    throw new Error(`Database directory ${dir} does not exist`);
  }
  if (!stats.isDirectory()) throw new Error(`Database directory ${dir} is not a directory`);
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    throw new Error(`Database directory ${dir} is not writable`);
  }
}

/**
 * Which database file to open:
 *   1. DATABASE_PATH, when set (tests use ':memory:').
 *   2. The Railway volume, whenever RAILWAY_VOLUME_MOUNT_PATH is set, whatever NODE_ENV says.
 *      The directory must already exist and be writable; it is never created here.
 *   3. In production with no volume: throws. There is no fallback to /app, /tmp or memory,
 *      because a fallback starts the app on an empty database that is lost on restart.
 *   4. Otherwise (local development): painting_business.db in the working directory.
 */
export function resolveDatabasePath(
  env: PathEnv = process.env,
  cwd: string = process.cwd(),
  checkDir: (dir: string) => void = assertWritableDir
): string {
  if (env.DATABASE_PATH) return env.DATABASE_PATH;

  const volume = env.RAILWAY_VOLUME_MOUNT_PATH;
  if (volume) {
    try {
      checkDir(volume);
    } catch (error) {
      throw new Error(`Refusing to start: cannot use the Railway volume at ${volume}: ${(error as Error).message}`);
    }
    return path.join(volume, DB_FILE_NAME);
  }

  if (isProductionEnv(env)) {
    throw new Error('Refusing to start: production with no RAILWAY_VOLUME_MOUNT_PATH (and no DATABASE_PATH). Attach the volume; the app will not fall back to a temporary database.');
  }

  return path.join(cwd, DB_FILE_NAME);
}
