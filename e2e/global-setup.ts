import {IMAGE, clearCache, startStack} from './stack';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const buildMedia = require('./media.js') as (image: string) => void;

export default async function globalSetup(): Promise<void> {
  buildMedia(IMAGE);
  clearCache();
  await startStack(true);
}
