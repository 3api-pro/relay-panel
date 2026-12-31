import { offsiteKey, objectStore, retrieve } from '../operations/offsite.js';
const [provider, object, target] = process.argv.slice(2);
if (!provider || !object || !target) throw Error('Usage: npm run backup:fetch -- s3|oss object-key new-file');
try {
  await retrieve(await objectStore(provider), offsiteKey(), object, target);
  console.log('Verified and decrypted / 解密及校验通过');
} catch {
  console.error('Download failed. Check credentials, key, object, free space and output path.');
  process.exitCode = 1;
}
