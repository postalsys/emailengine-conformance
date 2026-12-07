// The at-rest formats a build writes that a scenario has to read itself: an encrypted value
// ($wd01$ / $wd02$, aes-256-gcm under a key derived from the instance secret and the value's salt) and the TOTP code
// of a stored seed (RFC 6238: SHA-1, six digits, 30-second steps, the seed's ASCII bytes as the shared secret). Both
// are public contracts, pinned by the committed vectors (fixtures/vectors.json), not copies of the build's code.

import crypto from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2 = promisify(crypto.pbkdf2);
const scrypt = promisify(crypto.scrypt) as (secret: string, salt: Buffer, length: number) => Promise<Buffer>;

/** Decrypts a value a build stored encrypted; a value in no known scheme is returned as it is */
export async function decryptValue(value: string, secret: string): Promise<string> {
    const parts = value.split('$');
    const [, scheme, cipher, authTag, iv, salt, data] = parts;
    if (parts.length !== 7 || !scheme || !cipher || !authTag || !iv || !salt || !data) {
        return value;
    }
    const saltBytes = Buffer.from(salt, 'hex');
    let key: Buffer;
    switch (scheme) {
        case 'wd01':
            key = await scrypt(secret, saltBytes, 32);
            break;
        case 'wd02':
            // derived off the event loop: 600000 rounds would otherwise stall every server the test runs
            key = await pbkdf2(secret, saltBytes, 600000, 32, 'sha256');
            break;
        default:
            throw new Error(`An encryption scheme this suite does not know: ${scheme}`);
    }
    const decipher = crypto.createDecipheriv(cipher as crypto.CipherGCMTypes, key, Buffer.from(iv, 'hex'));
    decipher.setAuthTag(Buffer.from(authTag, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'hex')), decipher.final()]).toString('utf8');
}

/** The TOTP code of a seed at a time */
export function totpCode(seed: string, at = Date.now()): string {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
    const digest = crypto.createHmac('sha1', Buffer.from(seed, 'ascii')).update(counter).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}
